#!/usr/bin/env python3
"""
BLE worker for the signalk-bms-ble plugin.

Connects to any number of BMS over Bluetooth LE (via bleak / BlueZ-DBus,
same stack used during protocol diagnosis — avoids the HCI-socket conflicts
noble/HCI-raw approaches have with a running bluetoothd) and holds one
persistent connection per device for the worker's whole lifetime, printing
one JSON object per line to stdout for every fresh reading pushed by the
device's own BLE notifications. All logging goes to stderr so stdout stays
clean newline-delimited JSON for the parent Node process.

Why persistent connections instead of poll/disconnect cycles: an earlier
design reconnected on every poll (discover -> connect -> read -> disconnect,
repeated every couple of seconds). That repeated discovery was found live to
be the main source of intermittent "did not advertise" failures - a device
could work fine for many cycles and then fail for several in a row, even
though a plain `bluetoothctl scan` always found it and the vendor's own app
it just connects once and stays connected, same as this. A quick live
experiment confirmed a single adapter can hold multiple simultaneous BMS
connections open (the "only one GATT operation at a time" limit turned out
to apply to *establishing* connections, not to *holding* several already-
open ones) - so each device gets its own long-lived asyncio task that
connects once (serialized against the others to avoid "Operation already in
progress" during the connect itself), subscribes to notifications, and just
keeps listening. A device that drops reconnects on its own without
affecting the others.

Single long-lived process (one asyncio event loop for the worker's whole
lifetime) rather than a subprocess per poll attempt — a previous per-poll-
subprocess design was too heavy for a memory-constrained Raspberry Pi
(416MB RAM), where several concurrent Python interpreters pushed the system
into swapping and made SignalK itself unresponsive. See
diag/findings/PROTOCOL_NOTES.md for that investigation. The tradeoff: a rare
BlueZ/DBus hang (observed once, see WATCHDOG_TIMEOUT_S) can no longer be
isolated to a throwaway subprocess, so a watchdog thread hard-exits this
whole process if no device has made progress in too long; the parent
(lib/bleWorker.js) already auto-restarts a dead worker, so this just costs
one reconnect cycle instead of hanging forever.

Devices are configured via the BMS_DEVICES env var, MAC address and brand
are never hardcoded: a JSON array like
  [{"id": "house-1", "type": "jk", "address": "11:22:33:44:55:66"},
   {"id": "daly-1", "type": "daly", "address": "11:22:33:44:55:67"}]

Adding a new BMS brand/protocol: subclass Protocol below, implement feed()
to turn raw notification bytes into a reading dict, and add an entry to
PROTOCOLS. No other code needs to change; the "type" field in BMS_DEVICES
then selects it.

Output line shape:
  {"id": "...", "packVoltage": 13.4, "current": 18.9, "soc": 56.1,
   "cellVoltages": [3.355, 3.363, ...]}
or on error:
  {"id": "...", "error": "..."}
"""
import asyncio
import json
import os
import sys
import threading
import time

from bleak import BleakClient, BleakScanner

# Time to wait between reconnect attempts for a device that dropped or
# never connected in the first place.
RECONNECT_DELAY_S = 5
# How long to wait for a device to show up in a discovery scan before
# giving up on this connection attempt (it'll be retried).
DISCOVER_TIMEOUT_S = 20
CONNECT_TIMEOUT_S = 15
# Hard outer bound on the whole discover+connect+settle sequence, on top of
# bleak's own DISCOVER_TIMEOUT_S/CONNECT_TIMEOUT_S. Observed live on the Pi
# (BlueZ 5.66, not reproduced locally on BlueZ 5.85): bleak's scanner
# teardown after a timed-out find_device_by_address() talks to BlueZ over
# DBus with no timeout of its own (BleakScannerBlueZDBus.stop() just awaits
# StopDiscovery unconditionally) - if that hangs, find_device_by_address()
# can block far longer than its own `timeout` argument promises, holding
# connect_lock and starving every other device for minutes. This wraps the
# whole sequence in an explicit timeout so a stuck attempt is abandoned and
# connect_lock released for the next device, rather than relying solely on
# the (much coarser, whole-process-killing) watchdog to eventually notice.
LOCK_TIMEOUT_S = DISCOVER_TIMEOUT_S + CONNECT_TIMEOUT_S + 15
# Once connected, how long without a single fresh reading before treating
# the connection as dead and reconnecting. Generous: some protocols only
# push new data every few seconds, and BLE notifications are inherently a
# bit bursty.
STALE_CONNECTION_S = 60
# Hard ceiling on any one device going without progress (whether waiting to
# connect or waiting on an already-open connection) before the watchdog
# thread hard-exits the whole process - see module docstring for why a
# plain asyncio timeout is not trusted to be enough on its own (BlueZ/DBus
# can leave a coroutine blocked in a kernel wait that asyncio's cooperative
# cancellation can't interrupt). Set comfortably above the largest
# individual timeout above so a single slow-but-working device doesn't
# trigger it.
WATCHDOG_TIMEOUT_S = max(DISCOVER_TIMEOUT_S + CONNECT_TIMEOUT_S, STALE_CONNECTION_S) + 30


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def emit(obj):
    print(json.dumps(obj), flush=True)


# Sanity bounds applied to every parsed reading regardless of protocol,
# before it's published. These exist because a checksum-valid frame can
# still be *misparsed*: JkProtocol.FIELD_OFFSET in particular is a value
# verified against one specific piece of hardware, and other JK firmware/
# board generations are documented (see diag/findings/PROTOCOL_NOTES.md) to
# use a different offset. A wrong offset still produces a frame that passes
# its checksum (the checksum only covers frame integrity, not field
# meaning) but reads pack voltage/current/SOC from the wrong bytes - e.g.
# picking up part of a cell-voltage array as if it were the SOC byte. The
# result is a plausible-looking number, not an obvious garbage value or a
# crash, so it would otherwise reach SignalK (and a boat's instruments)
# silently. Rejecting readings outside physically-sane battery ranges turns
# that silent-corruption failure mode into a visible "device not supported"
# error instead.
SOC_RANGE = (0, 100)
PACK_VOLTAGE_RANGE = (0.5, 1000)  # single cell to a large series pack
CURRENT_RANGE = (-2000, 2000)  # amps; generous headroom over any BMS this size


def implausible_reading_reason(reading: dict) -> "str | None":
    soc = reading.get("soc")
    if soc is not None and not (SOC_RANGE[0] <= soc <= SOC_RANGE[1]):
        return f"soc={soc} outside {SOC_RANGE[0]}-{SOC_RANGE[1]}%"
    voltage = reading.get("packVoltage")
    if voltage is not None and not (PACK_VOLTAGE_RANGE[0] <= voltage <= PACK_VOLTAGE_RANGE[1]):
        return f"packVoltage={voltage} outside {PACK_VOLTAGE_RANGE[0]}-{PACK_VOLTAGE_RANGE[1]}V"
    current = reading.get("current")
    if current is not None and not (CURRENT_RANGE[0] <= current <= CURRENT_RANGE[1]):
        return f"current={current} outside {CURRENT_RANGE[0]}-{CURRENT_RANGE[1]}A"
    return None


class Protocol:
    """Base class for a BMS BLE protocol. One instance per device."""

    #: GATT characteristic UUID to subscribe to for notifications.
    notify_char = None
    #: GATT characteristic UUID to write requests to (defaults to notify_char
    #: for single-characteristic protocols like JK's UART passthrough).
    write_char = None

    #: Optional separate characteristic to write an authentication key to
    #: once, right after notifications are enabled and before the first
    #: request - see WattcycleProtocol, the only protocol needing this so
    #: far. None for protocols with no auth step.
    auth_char = None
    #: Bytes to write to auth_char, and how long to wait afterward before
    #: sending the first request() - see WattcycleProtocol.
    auth_key = None
    auth_settle_s = 0

    def request(self) -> bytes:
        """Bytes to write to trigger a status response."""
        raise NotImplementedError

    def extra_requests(self):
        """Optional further request frames to write after the initial one,
        each after a short delay. Some BMS (observed on JK02) only start
        pushing the live-data frame after a *second*, different request
        (e.g. a device-info query) primes them - the first request alone
        only yields settings/device-info frames. Override if needed."""
        return []

    #: Seconds between repeated request() writes while connected. Some BMS
    #: (observed on Daly D2) only answer a request once and go silent
    #: afterwards rather than pushing fresh frames on their own - unlike
    #: JK02, which keeps pushing 0x02 cell-info frames unprompted once
    #: nudged via extra_requests(). Override to None for protocols that do
    #: free-run so we don't write to the device needlessly.
    request_interval_s = None

    def feed(self, chunk: bytes):
        """Feed one notification's raw bytes. Return a parsed reading dict
        once a complete, validated frame has been assembled, else None."""
        raise NotImplementedError

    async def stream(self, client: BleakClient, on_reading, setup_lock: asyncio.Lock):
        """Subscribe to notifications and keep calling on_reading(dict) for
        every complete, validated frame received, for as long as the caller
        awaits this coroutine (typically until the connection drops or is
        cancelled). Sends the initial request, then extra_requests() as
        needed to get the device to start pushing data - see
        extra_requests() docstring - but once readings are flowing this
        just listens; the device keeps pushing on its own.

        setup_lock serializes GATT setup (start_notify + the initial
        request(s), up to the first reading) across devices - observed
        live: two devices reaching this point on the same adapter at
        almost the same moment can make write_gatt_char() fail with a GATT
        "Unlikely Error", not just the discover+connect step. Held only
        until the first reading (or a timeout) so it doesn't block other
        devices' setup once this one is just idly listening/re-requesting."""
        write_char = self.write_char or self.notify_char
        got_first_reading = asyncio.Event()

        def handler(_sender, data: bytearray):
            reading = self.feed(bytes(data))
            if reading is not None:
                got_first_reading.set()
                on_reading(reading)

        async with setup_lock:
            await client.start_notify(self.notify_char, handler)
            try:
                if self.auth_char is not None:
                    await client.write_gatt_char(self.auth_char, self.auth_key, response=False)
                    if self.auth_settle_s:
                        await asyncio.sleep(self.auth_settle_s)
                await client.write_gatt_char(write_char, self.request(), response=False)
                for extra in self.extra_requests():
                    try:
                        await asyncio.wait_for(got_first_reading.wait(), timeout=1.5)
                        break  # already got a reading, no need to send more nudges
                    except asyncio.TimeoutError:
                        pass
                    await client.write_gatt_char(write_char, extra, response=False)
                await asyncio.wait_for(got_first_reading.wait(), timeout=CONNECT_TIMEOUT_S)
            except BaseException:
                await client.stop_notify(self.notify_char)
                raise
        try:
            if self.request_interval_s is None:
                # Free-running: the device keeps pushing frames on its own,
                # just stay connected and let the notify handler keep
                # firing on_reading() until the caller cancels us (e.g.
                # because the connection dropped).
                await asyncio.Event().wait()
            else:
                # This protocol only answers once per request and then
                # goes quiet - keep re-requesting periodically for as long
                # as we're connected.
                while True:
                    await asyncio.sleep(self.request_interval_s)
                    await client.write_gatt_char(write_char, self.request(), response=False)
        finally:
            await client.stop_notify(self.notify_char)


class JkProtocol(Protocol):
    """JK-BMS JK02 family. Service 0xFFE0, single char 0xFFE1 (UART passthrough)."""

    SERVICE_UUID = "0000ffe0-0000-1000-8000-00805f9b34fb"
    notify_char = "0000ffe1-0000-1000-8000-00805f9b34fb"

    RSP_HEADER = bytes([0x55, 0xAA, 0xEB, 0x90])
    INFO_FRAME_LEN = 300
    # Verified against JK-B2A8S20P hardware: pack voltage / current / SOC
    # live 32 bytes further into the frame than the "32S" layout published
    # by syssi/esphome-jk-bms. Other JK firmware/board generations may use
    # a different offset (0 or 16) - see diag/findings/PROTOCOL_NOTES.md.
    FIELD_OFFSET = 32

    def __init__(self):
        self._buf = bytearray()

    @staticmethod
    def _sum8(data: bytes) -> int:
        return sum(data) & 0xFF

    def request(self) -> bytes:
        return self._command(0x96)  # cell-info: on its own only yields settings/device-info

    def extra_requests(self):
        # Observed live: the device-info request (0x97) is what actually
        # makes this unit start pushing 0x02 cell-info frames; 0x96 alone
        # does not. Confirmed reproducible across repeated connections -
        # see diag/findings/PROTOCOL_NOTES.md.
        return [self._command(0x97)]

    def _command(self, cmd: int) -> bytes:
        frame = bytes([0xAA, 0x55, 0x90, 0xEB, cmd, 0x00]) + bytes(13)
        return frame + bytes([self._sum8(frame)])

    def feed(self, chunk: bytes):
        self._buf += chunk
        idx = self._buf.find(self.RSP_HEADER)
        if idx == -1:
            return None
        if idx > 0:
            del self._buf[:idx]
        if len(self._buf) < self.INFO_FRAME_LEN:
            return None
        frame = bytes(self._buf[: self.INFO_FRAME_LEN])
        del self._buf[: self.INFO_FRAME_LEN]
        if frame[4] != 0x02:
            return None  # settings/device-info frame, keep waiting for cell-info
        expected = frame[self.INFO_FRAME_LEN - 1]
        actual = self._sum8(frame[: self.INFO_FRAME_LEN - 1])
        if expected != actual:
            return None
        return self._parse(frame)

    def _parse(self, frame: bytes) -> dict:
        off = self.FIELD_OFFSET

        cell_voltages = []
        for i in range(32):
            pos = 6 + i * 2
            mv = frame[pos] | (frame[pos + 1] << 8)
            if mv != 0:
                cell_voltages.append(mv / 1000)

        def u32(pos):
            return frame[pos] | (frame[pos + 1] << 8) | (frame[pos + 2] << 16) | (frame[pos + 3] << 24)

        def i32(pos):
            v = u32(pos)
            return v - 0x100000000 if v & 0x80000000 else v

        def i16(pos):
            v = frame[pos] | (frame[pos + 1] << 8)
            return v - 0x10000 if v & 0x8000 else v

        reading = {
            "cellVoltages": cell_voltages,
            "packVoltage": u32(118 + off) / 1000,
            "current": i32(126 + off) / 1000,
            "soc": frame[141 + off],
            # esphome-jk-bms calls this field "full_charge_capacity" (its
            # sensor name) despite the JK02 field being labeled
            # Nominal_Capacity in most protocol notes - it's the BMS's own
            # current calibrated full-charge capacity (drifts with cell
            # aging/calibration), not a fixed factory nameplate value.
            # Offset 146 relative to the same FIELD_OFFSET-shifted base
            # used above, u32 x 0.001 Ah. Cross-checked against the 0x01
            # settings frame's "Nominal battery capacity" field (offset
            # 130, unshifted) - both agree (105.000 Ah on this hardware).
            "fullChargeCapacityAh": u32(146 + off) / 1000,
        }

        # Temperature fields, unverified against real hardware - mirrors
        # lib/protocols/jk.js's readTempC; see that file's comment for the
        # documented standard-layout positions this is based on.
        def temp_c(standard_offset):
            t = i16(standard_offset + off) / 10
            return t if -60 < t < 150 else None

        mos_temp_c = temp_c(144)
        if mos_temp_c is not None:
            reading["mosTemperatureC"] = mos_temp_c
        temp1_c = temp_c(162)
        if temp1_c is not None:
            reading["batteryTemperatureC"] = temp1_c
        temp2_c = temp_c(164)
        if temp2_c is not None:
            reading["batteryTemperature2C"] = temp2_c

        return reading


class DalyProtocol(Protocol):
    """Daly Smart BMS D2 dialect. Service 0xFFF0, notify 0xFFF1, write 0xFFF2."""

    SERVICE_UUID = "0000fff0-0000-1000-8000-00805f9b34fb"
    notify_char = "0000fff1-0000-1000-8000-00805f9b34fb"
    write_char = "0000fff2-0000-1000-8000-00805f9b34fb"

    CURRENT_OFFSET = 30000
    # Confirmed live: Daly answers each 0xD2 0x03 request once and then
    # goes quiet - it does not free-run like JK02 does.
    request_interval_s = 5

    @staticmethod
    def _crc16_modbus(data: bytes) -> int:
        crc = 0xFFFF
        for b in data:
            crc ^= b
            for _ in range(8):
                crc = (crc >> 1) ^ 0xA001 if crc & 1 else crc >> 1
        return crc & 0xFFFF

    # 80 registers (0x0000-0x004F) instead of the 62 (0x3E) used before the
    # temperature feature - see lib/protocols/daly.js's REGISTER_COUNT
    # comment for the register-map source and reasoning.
    REGISTER_COUNT = 0x50

    def request(self) -> bytes:
        frame = bytes([0xD2, 0x03, 0x00, 0x00, 0x00, self.REGISTER_COUNT])
        crc = self._crc16_modbus(frame)
        return frame + bytes([crc & 0xFF, (crc >> 8) & 0xFF])

    def feed(self, chunk: bytes):
        frame = chunk
        if len(frame) < 5 or frame[0] != 0xD2 or frame[1] != 0x03:
            return None
        byte_count = frame[2]
        total = 3 + byte_count + 2
        if len(frame) < total:
            return None
        payload = frame[3 : 3 + byte_count]
        crc_expected = frame[3 + byte_count] | (frame[4 + byte_count] << 8)
        crc_actual = self._crc16_modbus(frame[: 3 + byte_count])
        if crc_expected != crc_actual:
            return None
        return self._parse(payload)

    # Daly encodes temperatures as raw - 40 -> degC. Unverified against
    # real hardware - mirrors lib/protocols/daly.js's readTempC.
    TEMP_ZERO_OFFSET = 40

    def _parse(self, payload: bytes) -> dict:
        def reg(i):
            pos = i * 2
            if pos + 1 >= len(payload):
                return None
            return (payload[pos] << 8) | payload[pos + 1]

        def temp_c(i):
            raw = reg(i)
            if raw is None:
                return None
            t = raw - self.TEMP_ZERO_OFFSET
            return t if -40 < t < 150 else None

        cell_count = reg(0x31) or 0
        cell_voltages = [reg(i) / 1000 for i in range(cell_count)]

        reading = {
            "cellVoltages": cell_voltages,
            "packVoltage": reg(0x28) / 10,
            "current": (reg(0x29) - self.CURRENT_OFFSET) / 10,
            "soc": reg(0x2A) / 10,
            # Register 0x30, x0.1 Ah. Confirmed live on both units here
            # (279.4 and 280.0 Ah on nominally-280Ah cells) - reads as the
            # BMS's own current full-charge capacity, not a fixed nameplate
            # constant (the two units differ slightly), consistent with
            # JkProtocol's fullChargeCapacityAh below.
            "fullChargeCapacityAh": reg(0x30) / 10,
        }

        # Registers 0x20-0x27 (up to 8 sensors) - see
        # lib/protocols/daly.js's parse() for details.
        battery_temps_c = [t for i in range(8) if (t := temp_c(0x20 + i)) is not None]
        if battery_temps_c:
            reading["batteryTemperatureC"] = battery_temps_c[0]
            reading["batteryTemperaturesC"] = battery_temps_c

        # Register 0x42 - only present when the request read 80 registers
        # (see REGISTER_COUNT above); reg()'s length guard handles a reply
        # from firmware that only honors the smaller 62-register form.
        mos_temp_c = temp_c(0x42)
        if mos_temp_c is not None:
            reading["mosTemperatureC"] = mos_temp_c

        return reading


class WattcycleProtocol(Protocol):
    """WattCycle/XDZN BMS (WATT protocol). Service 0xFFF0, notify 0xFFF1,
    write 0xFFF2, auth 0xFFFA. Ported from
    github.com/qume/wattcycle_ble (PROTOCOL.md + protocol.py) - like
    lib/protocols/wattcycle.js, UNVERIFIED against real hardware (no
    device available). See that file's top comment for the full
    reasoning. Requested in
    github.com/matztam/signalk-bms-ble/issues/1.

    Unlike jk.js/daly.js's port to bleApiWorker.js, this protocol's
    auth_char/auth_key/auth_settle_s hooks on the Protocol base class
    let this path reproduce wattcycle_ble's exact verified-working
    sequence (notify enabled, then auth write, then a settle delay,
    then the first request) - the ordering risk documented in
    wattcycle.js's top comment is specific to the server-BLE-API
    backend's GATTSubscriptionDescriptor, which cannot express that
    ordering. This Python fallback path does not have that risk.
    """

    notify_char = "0000fff1-0000-1000-8000-00805f9b34fb"
    write_char = "0000fff2-0000-1000-8000-00805f9b34fb"
    auth_char = "0000fffa-0000-1000-8000-00805f9b34fb"
    auth_key = b"HiLink"
    auth_settle_s = 0.5

    FRAME_HEAD = 0x7E
    FRAME_HEAD_ALT = 0x1E
    FRAME_TAIL = 0x0D
    MIN_FRAME_SIZE = 11
    DP_ANALOG_QUANTITY = 0x8C

    # Same as DalyProtocol - WattCycle answers a request once and goes
    # quiet, it does not free-run.
    request_interval_s = 5

    def __init__(self):
        self._buf = bytearray()

    @staticmethod
    def _crc16_modbus(data: bytes) -> int:
        # Identical algorithm to DalyProtocol._crc16_modbus - see
        # wattcycle.js's crc16Modbus comment for why this standard
        # Modbus CRC16 matches wattcycle_ble's table-based
        # implementation despite looking different at a glance.
        crc = 0xFFFF
        for b in data:
            crc ^= b
            for _ in range(8):
                crc = (crc >> 1) ^ 0xA001 if crc & 1 else crc >> 1
        return crc & 0xFFFF

    def request(self) -> bytes:
        frame = bytes([0x7E, 0x00, 0x01, 0x03, 0x00, self.DP_ANALOG_QUANTITY, 0x00, 0x00])
        crc = self._crc16_modbus(frame)
        return frame + bytes([crc & 0xFF, (crc >> 8) & 0xFF, self.FRAME_TAIL])

    def feed(self, chunk: bytes):
        self._buf += chunk
        if len(self._buf) < 8:
            return None
        if self._buf[0] not in (self.FRAME_HEAD, self.FRAME_HEAD_ALT):
            idx = next(
                (i for i, b in enumerate(self._buf) if b in (self.FRAME_HEAD, self.FRAME_HEAD_ALT)),
                None,
            )
            if idx is None:
                self._buf.clear()
                return None
            del self._buf[:idx]
            if len(self._buf) < 8:
                return None

        data_len = (self._buf[6] << 8) | self._buf[7]
        total = data_len + self.MIN_FRAME_SIZE
        if len(self._buf) < total:
            return None

        frame = bytes(self._buf[:total])
        del self._buf[:total]

        if frame[-1] != self.FRAME_TAIL:
            return None
        if frame[3] == 0x86:  # device-reported error
            return None

        crc_expected = frame[total - 3] | (frame[total - 2] << 8)
        crc_actual = self._crc16_modbus(frame[: total - 3])
        if crc_expected != crc_actual:
            return None

        start_address = (frame[4] << 8) | frame[5]
        if start_address != self.DP_ANALOG_QUANTITY:
            return None

        return self._parse_analog_quantity(frame[8 : 8 + data_len])

    @staticmethod
    def _read_signed_watt_current(data: bytes, offset: int):
        b0 = data[offset]
        b1 = data[offset + 1]
        is_negative = (b0 & 0x80) != 0
        has_decimal = (b0 & 0x40) != 0
        raw = b1 | ((b0 & 0x3F) << 8)
        current = raw / 10.0 if has_decimal else float(raw)
        return -current if is_negative else current

    def _parse_analog_quantity(self, data: bytes) -> dict:
        off = 0

        def read_u16():
            nonlocal off
            v = (data[off] << 8) | data[off + 1]
            off += 2
            return v

        cell_count = data[off]
        off += 1
        cell_voltages = []
        for _ in range(cell_count):
            cell_voltages.append(read_u16() / 1000)

        temperature_count = data[off]
        off += 1
        # (raw - 2730) / 10 -> degC: WattCycle encodes temperature in
        # deciKelvin, not the raw-minus-40 degC offset JK/Daly use.
        mos_temperature_c = (read_u16() - 2730) / 10
        pcb_temperature_c = (read_u16() - 2730) / 10
        cell_temperatures_c = []
        for _ in range(temperature_count - 2):
            cell_temperatures_c.append((read_u16() - 2730) / 10)

        current = self._read_signed_watt_current(data, off)
        off += 2
        pack_voltage = read_u16() / 100
        remaining_capacity_ah = read_u16() / 10
        full_charge_capacity_ah = read_u16() / 10
        off += 2  # cycle count - not currently surfaced
        off += 2  # design (nameplate) capacity - not currently surfaced
        soc = read_u16()

        reading = {
            "cellVoltages": cell_voltages,
            "packVoltage": pack_voltage,
            "current": current,
            "soc": soc,
            "fullChargeCapacityAh": full_charge_capacity_ah,
            "remainingCapacityAh": remaining_capacity_ah,
            "mosTemperatureC": mos_temperature_c,
            "batteryTemperatureC": pcb_temperature_c,
        }
        if cell_temperatures_c:
            reading["batteryTemperaturesC"] = cell_temperatures_c

        return reading


# Registry mapping the "type" field in BMS_DEVICES to a Protocol subclass.
# To support a new brand: write a Protocol subclass above and add it here.
PROTOCOLS = {
    "jk": JkProtocol,
    "daly": DalyProtocol,
    "wattcycle": WattcycleProtocol,
}


class Watchdog:
    """Each device task pets its own key regularly (on connect attempts,
    reconnects, and every reading); a background thread checks whether any
    of them has gone quiet for too long and hard-exits the whole process if
    so. This is the only reliable way found to escape a BlueZ/DBus call
    that never returns and doesn't respond to asyncio cancellation (see
    module docstring) without paying for a subprocess per device. A single
    process-wide exit (rather than per-device recovery) is deliberate: a
    device that's stuck long enough to trip this is more likely a wedged
    adapter/DBus connection than a per-device problem, and restarting the
    whole worker resets that shared state for everyone."""

    def __init__(self, timeout_s: float):
        self._timeout_s = timeout_s
        self._last_pet = {}
        self._stop = False

    def pet(self, device_id: str):
        self._last_pet[device_id] = time.monotonic()

    def stop(self):
        self._stop = True

    def run(self):
        while not self._stop:
            time.sleep(1)
            now = time.monotonic()
            for device_id, last_pet in self._last_pet.items():
                if now - last_pet > self._timeout_s:
                    log(
                        f"watchdog: no progress for {self._timeout_s:.0f}s "
                        f"(stuck on {device_id!r}) - exiting so the "
                        "supervisor can restart us"
                    )
                    sys.stderr.flush()
                    sys.stdout.flush()
                    os._exit(1)  # deliberately skips cleanup - a clean
                    # shutdown is exactly what's not possible if
                    # bleak/BlueZ is wedged.


async def run_device(device: dict, watchdog: Watchdog, connect_lock: asyncio.Lock):
    """Hold a single persistent connection to one device, forever. Discovery
    only happens once per connection attempt (not once per reading) - this
    is the whole point of the persistent-connection architecture: repeated
    discovery was the actual source of intermittent "did not advertise"
    failures, not the devices themselves being flaky (confirmed live: the
    vendor app, which also connects once and stays connected, never had
    this problem; see diag/findings/PROTOCOL_NOTES.md). On any disconnect
    or error, wait RECONNECT_DELAY_S and reconnect from scratch.

    connect_lock serializes the discover+connect phase across all devices -
    not just at startup but for the lifetime of the process, since any
    device can independently drop and reconnect at any time. Without this,
    a reconnect on one device can race a reconnect (or the initial connect)
    on another and both fail with "Operation already in progress" - BlueZ
    only supports one discovery/connect operation in flight at a time, but
    holding an already-open connection doesn't need the lock at all."""
    device_id = device["id"]
    protocol_cls = PROTOCOLS[device["type"]]

    async def discover_and_connect():
        async with connect_lock:
            found = await BleakScanner.find_device_by_address(device["address"], timeout=DISCOVER_TIMEOUT_S)
            if found is None:
                # Deliberately not TimeoutError: asyncio.TimeoutError is the
                # same class as the builtin TimeoutError (since Python
                # 3.11), so raising TimeoutError here would also be caught
                # by the `except asyncio.TimeoutError` below - masking this
                # more specific, faster-to-happen ("device isn't advertising")
                # failure behind the generic "50s exceeded, BlueZ might be
                # stuck" message and its much longer LOCK_TIMEOUT_S in the
                # log, even though this raises after DISCOVER_TIMEOUT_S.
                raise RuntimeError(f"{device['address']} did not advertise within {DISCOVER_TIMEOUT_S:.0f}s")
            client = BleakClient(found, timeout=CONNECT_TIMEOUT_S)
            await client.connect()
            # BlueZ sometimes reports the connection as established
            # before GATT service resolution has actually finished,
            # causing an immediate start_notify()/write_gatt_char() to
            # fail with "Service Discovery has not been performed yet".
            # A short settle delay avoids the race (observed live;
            # bleak has no built-in wait for "services truly ready").
            # Kept inside connect_lock along with stream()'s own
            # setup_lock use: two devices settling/setting up at once
            # was observed to also collide, not just discover+connect.
            await asyncio.sleep(1.5)
            log(f"{device_id} ({device['address']}): connected")
            return client

    while True:
        watchdog.pet(device_id)
        try:
            try:
                # Note: if the timeout lands in the narrow window after a
                # successful client.connect() but before this returns (the
                # 1.5s settle sleep), the connection is abandoned without
                # an explicit disconnect() - accepted tradeoff, since that
                # window can't itself hang and BlueZ will clean up the
                # stale connection on its own; not worth the extra
                # bookkeeping to avoid such a rare, self-healing case.
                client = await asyncio.wait_for(discover_and_connect(), timeout=LOCK_TIMEOUT_S)
            except asyncio.TimeoutError:
                raise TimeoutError(
                    f"{device['address']}: discover+connect exceeded {LOCK_TIMEOUT_S:.0f}s "
                    "(BlueZ likely stuck tearing down the scan) - abandoning this attempt"
                ) from None

            try:
                protocol = protocol_cls()

                def on_reading(reading: dict):
                    watchdog.pet(device_id)
                    reason = implausible_reading_reason(reading)
                    if reason is not None:
                        # Don't reconnect-loop on this - a wrong offset is a
                        # static property of this device/firmware, not a
                        # transient BLE hiccup, so retrying just repeats the
                        # same misparse. Report once per reading instead so
                        # the cause (not just "no data") is visible in the
                        # plugin's SignalK status and this device's readings
                        # never reach SignalK.
                        log(f"{device_id}: implausible reading, dropped ({reason})")
                        emit(
                            {
                                "id": device_id,
                                "error": (
                                    f"implausible reading ({reason}) - this BMS's firmware/"
                                    "hardware generation may need a different field offset; "
                                    "see diag/findings/PROTOCOL_NOTES.md and please open an "
                                    "issue with your device model"
                                ),
                            }
                        )
                        return
                    emit({"id": device_id, **reading})

                await protocol.stream(client, on_reading, connect_lock)
            finally:
                await client.disconnect()
        except Exception as exc:  # noqa: BLE001 - report and keep retrying
            log(f"{device_id} ({device['address']}): {exc!r}")
            emit({"id": device_id, "error": str(exc)})

        log(f"{device_id}: disconnected, reconnecting in {RECONNECT_DELAY_S}s")
        await asyncio.sleep(RECONNECT_DELAY_S)


async def run_all(devices: list, watchdog: Watchdog):
    """Launch one persistent-connection task per device, sharing a single
    connect_lock so discovery+connect (whether the initial one or any later
    reconnect) is always serialized across devices - BlueZ only supports
    one such operation in flight at a time. Once a device is connected,
    holding its connection open runs fully in parallel with the others.
    Proven live: two simultaneous persistent connections held open for 60+s
    with zero errors, see diag/findings/PROTOCOL_NOTES.md."""
    connect_lock = asyncio.Lock()
    tasks = [asyncio.create_task(run_device(device, watchdog, connect_lock)) for device in devices]
    await asyncio.gather(*tasks)


def main():
    devices = json.loads(os.environ.get("BMS_DEVICES", "[]"))
    if not devices:
        log("BMS_DEVICES is empty — nothing to poll")
        return

    unknown = sorted({d["type"] for d in devices} - PROTOCOLS.keys())
    if unknown:
        log(f"Unknown device type(s) {unknown}, known types: {sorted(PROTOCOLS)}")
        devices = [d for d in devices if d["type"] in PROTOCOLS]
    if not devices:
        return

    watchdog = Watchdog(WATCHDOG_TIMEOUT_S)
    threading.Thread(target=watchdog.run, daemon=True).start()

    log(f"Starting persistent connections for {len(devices)} device(s)")
    asyncio.run(run_all(devices, watchdog))


if __name__ == "__main__":
    main()
