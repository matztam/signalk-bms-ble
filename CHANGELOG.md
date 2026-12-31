# Changelog

## 0.3.0

- WattCycle: fix the CRC byte order (high byte first on the wire, unlike
  Modbus RTU/Daly). Before, every real frame was rejected and the
  request was not the one real units answer; checked against frames
  captured from a real XDZN unit (also in the Python fallback).
- WattCycle: write the auth key after notifications are enabled (and
  again after every reconnect) through the GATT handle instead of as an
  init write, matching the order wattcycle_ble and bt-sensors-plugin-sk
  use on real hardware.
- WattCycle: read warning info (DP 0x8D) after every measurement and
  product info (DP 0x92) once per connection. New: cycles, state of
  health, design capacity, board temperature, per-cell balancing,
  protection/fault/warning flags (`protectionStatus`) and a
  `notifications.electrical.batteries.<id>.protectionStatus` notification
  (faults: alarm with sound; tripped protections: warn; warnings: alert).
  `capacity.remaining` now uses the BMS's own remaining Ah, and
  `temperature` the hottest cell sensor instead of the board sensor.
- WattCycle: switch between the two frame heads (0x7E/0x1E) when a
  connection gets no valid answer before the data timeout, and remember
  the head that answered per Bluetooth address across restarts (plugin
  data directory, `wattcycle-frame-heads.json`).
- New per-device setting `paths` to replace the SignalK path of any
  published value (all BMS types), e.g. to keep the paths used by
  bt-sensors-plugin-sk; see README "Custom paths".
- Per-device request interval `pollInterval` (Daly, WattCycle; 1-300 s,
  default 5), with the data timeout scaled to it.
- Units and descriptions for every published path, custom paths
  included, through the server's `setDefaultMetadata` (keeps what the
  user set).
- New values `bluetooth.rssi` (from the server's device table) and
  `bluetooth.reachable` (1/0), both overridable like the other paths.
- A custom path of `-` turns a single value off.
- Publish each device under its own `$source` (`signalk-bms-ble.<id>`)
  instead of `signalk-bms-ble.XX`, so several BMS can be told apart in
  source priorities and loggers.
- Status page: cycles, state of health, board temperature, balancing
  cells and active WattCycle protections.

- Add WattCycle/XDZN Smart BMS support (WATT protocol), requested in
  [#1](https://github.com/matztam/signalk-bms-ble/issues/1). New device
  type `wattcycle`. Ported from the independently-authored,
  reverse-engineered
  [wattcycle_ble](https://github.com/qume/wattcycle_ble) library.
  **Unverified against real hardware** - no WattCycle/XDZN device is
  currently available to this project; the frame parsing was checked
  against a real-world data sample a user posted in the issue, but the
  live BLE connection sequence (including an authentication write this
  BMS needs that JK/Daly don't) has not been tested end to end. See
  `diag/findings/PROTOCOL_NOTES.md` for a known risk specific to the
  server-BLE-API backend: its `GATTSubscriptionDescriptor` can only
  express "init writes, then subscribe to notifications", the opposite
  of the order wattcycle_ble's own verified-working implementation
  uses. The Python fallback backend does not have this risk. If you
  have this hardware, please test and report back via the issue.

- Add battery and MOSFET/semiconductor temperature readings for both
  JK-BMS and Daly Smart BMS, requested in
  [#2](https://github.com/matztam/signalk-bms-ble/issues/2). New paths:
  `electrical.batteries.<id>.temperature` (standard SignalK path, the
  primary battery temperature sensor, Kelvin),
  `electrical.batteries.<id>.batteryTemperatures.<n>.temperature`
  (per-sensor, for BMS models reporting more than one), and
  `electrical.batteries.<id>.mosTemperature` (plugin-specific extension
  path - the SignalK battery schema has no standard field for this).
  Daly's request now reads 80 registers instead of 62 to reach the
  MOSFET-temperature register.
  **These fields are unverified against real hardware** - based on the
  documented JK02/Daly-D2 register layouts (see
  `diag/findings/PROTOCOL_NOTES.md` for sources), not a live device this
  project currently has access to. If you have a device with temperature
  sensors, please open an issue confirming whether the values look right.

## 0.2.3

- Fix `capacity.timeRemaining` showing absurd values (e.g. "7.9e+29 h")
  on the status page when the discharge current is very close to zero
  (noise around zero right after a charge/discharge transition, before
  current smoothing settles). The value was technically finite, so it
  slipped past the existing `Number.isFinite` guard on the status page.
  Now suppressed (shows "—") whenever the smoothed discharge current is
  below 0.05 A, the same way it's already suppressed while charging or
  idle.

## 0.2.2

- The server-BLE-API backend now recovers from two failure modes that
  previously left a device stuck with no updates until the plugin was
  restarted:
  - A connection that stops delivering notifications without the server
    ever reporting a disconnect (e.g. a silent BlueZ-level hiccup) is now
    force-reconnected after 20 seconds without data, instead of sitting
    there looking "connected" forever.
  - Repeated `subscribeGATT` failures with "No provider ... can see
    &lt;mac&gt;" (the device simply isn't in the server's view) now get a
    diagnostic hint after about a minute of consecutive failures,
    pointing at BlueZ potentially already holding a stale/orphaned
    connection to the device from an earlier attempt that was never
    cleanly closed - a state this plugin has no way to fix itself, but
    `bluetoothctl disconnect <mac>` on the server does. Confirmed live:
    exactly this situation was found and fixed this way on a device that
    had gone stale for several minutes.

## 0.2.1

- Fix the server-BLE-API backend's GATT writes (JK's init writes, Daly's
  periodic request write) failing with `Write not permitted` on real
  hardware. The server's default is write-*with*-response; these
  devices' write characteristics only accept write-*without*-response,
  same as the Python fallback already did
  (`write_gatt_char(..., response=False)`). The new backend's
  descriptors now set `withResponse: false` to match.

## 0.2.0

- Use signalk-server's built-in BLE Provider API (`app.bleApi`, added in
  signalk-server 2.31.0) when available, instead of always spawning the
  Python `ble_worker.py` subprocess. The server now owns BLE discovery,
  GATT connection lifecycle, and reconnection directly - no Python, no
  venv, no hand-rolled connect-serialization lock or watchdog thread on
  servers that have it. Automatically falls back to the existing Python
  worker on older servers, so this is a drop-in upgrade either way; the
  plugin config page and SignalK log report which backend is active.
- Added `lib/protocols/jk.js` and `lib/protocols/daly.js`, plain-JS ports
  of the frame parsing previously only implemented in `ble_worker.py`,
  shared by the new server-BLE-API backend.

## 0.1.2

- Replace example device addresses and a couple of development-setup
  references in the README and diagnostic notes with generic
  placeholders (no functional change).

## 0.1.1

- Fix a regression where `Protocol.stream` was accidentally defined
  outside the `Protocol` class, causing every connection attempt to fail
  with `'DalyProtocol' object has no attribute 'stream'`.
- Fix the "device did not advertise" error being masked by a generic
  "discover+connect exceeded 50s" message (Python 3.11+ makes
  `asyncio.TimeoutError` and the builtin `TimeoutError` the same class,
  so the outer error handler was catching both).

## 0.1.0

Initial public release.

- Read state of charge, voltage, current and cell voltages from JK-BMS
  (JK02 protocol) and Daly Smart BMS (D2 dialect) devices over Bluetooth
  LE, and publish them under `electrical.batteries.<id>.*`.
- Publish `capacity.actual`, `capacity.remaining` and `capacity.timeRemaining`
  from the BMS-reported full-charge capacity, with current smoothing so
  `capacity.timeRemaining` doesn't jump around on brief load spikes.
- Mobile-friendly live status page at `/signalk-bms-ble/`.
- Reject and report readings that fall outside physically sane ranges
  (wrong field offset for an unrecognized firmware/hardware generation)
  instead of silently publishing incorrect values.
