'use strict'

// WattCycle/XDZN BMS (WATT protocol, Modbus-RTU-style framing over BLE).
// Service 0xFFF0, notify 0xFFF1, write 0xFFF2, auth 0xFFFA. Ported from
// github.com/qume/wattcycle_ble (PROTOCOL.md + protocol.py), a
// reverse-engineered library based on the device's own Android app, and
// from its JavaScript port in bt-sensors-plugin-sk
// (sensor_classes/wattcycle/protocol.js), which reads these BMS on real
// hardware. Requested in github.com/matztam/signalk-bms-ble/issues/1.
//
// Portions derived from wattcycle_ble:
//   MIT License - Copyright (c) 2025 Luke
//   Permission is hereby granted, free of charge, to any person obtaining
//   a copy of this software and associated documentation files (the
//   "Software"), to deal in the Software without restriction, including
//   without limitation the rights to use, copy, modify, merge, publish,
//   distribute, sublicense, and/or sell copies of the Software, and to
//   permit persons to whom the Software is furnished to do so, subject to
//   the following conditions: The above copyright notice and this
//   permission notice shall be included in all copies or substantial
//   portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT
//   WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.
//
// Connection sequence (see bleApiWorker.js): enable notifications on FFF1,
// write the auth key to FFFA, then request DP 0x92 (product info) once and
// DP 0x8C (analog quantity) periodically, each 0x8C answer followed by a
// DP 0x8D (warning info) request.

const SERVICE_UUID = '0000fff0-0000-1000-8000-00805f9b34fb'
const NOTIFY_CHAR = '0000fff1-0000-1000-8000-00805f9b34fb'
const WRITE_CHAR = '0000fff2-0000-1000-8000-00805f9b34fb'
const AUTH_CHAR = '0000fffa-0000-1000-8000-00805f9b34fb'

const AUTH_KEY = Buffer.from('HiLink', 'ascii')

// Most units use 0x7E; some firmware answers only to 0x1E (bt-sensors and
// wattcycle_ble probe both). Responses are accepted with either head.
const FRAME_HEAD = 0x7e
const FRAME_HEAD_ALT = 0x1e
const FRAME_TAIL = 0x0d
const FUNC_READ = 0x03
const FUNC_ERROR = 0x86
const DEVICE_ADDR = 0x01
const MIN_FRAME_SIZE = 11
// Largest DATA section a sane response can have (the product info block is
// 60 bytes, analog quantity for 32 cells and 8 sensors about 110). A larger
// length field means the assembler locked onto a 0x7E/0x1E byte inside
// another frame's data, so it resyncs instead of waiting for kilobytes.
const MAX_DATA_LEN = 512

const DP_ANALOG_QUANTITY = 0x8c // 140
const DP_WARNING_INFO = 0x8d // 141
const DP_PRODUCT_INFO = 0x92 // 146

// The device idles until asked, so analog quantity is re-requested on a
// fixed interval (same pattern as Daly's D2 dialect).
const REQUEST_INTERVAL_MS = 5000

// Standard Modbus CRC16 (init 0xFFFF, poly 0xA001).
function crc16Modbus (data) {
  let crc = 0xffff
  for (const b of data) {
    crc ^= b
    for (let i = 0; i < 8; i++) {
      crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1
    }
  }
  return crc & 0xffff
}

// Unlike Modbus RTU (and Daly), WattCycle puts the CRC on the wire high
// byte first. Verified against a frame captured from a real XDZN unit
// (wattcycle_ble's test fixture, also used in test/protocols/wattcycle.test.js):
// it only passes the check when read big-endian.
function frameCrc (frameWithoutCrc) {
  const crc = crc16Modbus(frameWithoutCrc)
  return Buffer.from([(crc >> 8) & 0xff, crc & 0xff])
}

// Old-protocol read frame (version 0x00, no infoData), as wattcycle_ble's
// build_read_frame() sends it by default.
function buildRequest (dp = DP_ANALOG_QUANTITY, head = FRAME_HEAD) {
  const frame = Buffer.from([head, 0x00, DEVICE_ADDR, FUNC_READ, (dp >> 8) & 0xff, dp & 0xff, 0x00, 0x00])
  return Buffer.concat([frame, frameCrc(frame), Buffer.from([FRAME_TAIL])])
}

function isHead (b) {
  return b === FRAME_HEAD || b === FRAME_HEAD_ALT
}

class WattcycleFrameAssembler {
  constructor () {
    this._buf = Buffer.alloc(0)
  }

  // BLE's ~20-byte default MTU splits responses across several
  // notifications. Feed one notification's bytes; returns the list of
  // frames completed by it (usually zero or one), each as
  // { dp, analog } | { dp, warning } | { dp, product } | { dp, error: true }.
  // Frames that fail the tail/CRC check are dropped one byte at a time so
  // a false start inside garbage can't swallow the next real frame.
  feed (chunk) {
    this._buf = this._buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this._buf, chunk])
    const out = []
    for (;;) {
      const start = this._buf.findIndex(isHead)
      if (start === -1) {
        this._buf = Buffer.alloc(0)
        break
      }
      if (start > 0) this._buf = this._buf.subarray(start)
      if (this._buf.length < 8) break

      // A real response header is head, version, address 0x01, function
      // 0x03 (or 0x86 for an error); checking address and function rules
      // out most 0x7E/0x1E bytes that are really data, before trusting
      // the length field behind them.
      const func = this._buf[3]
      const dataLen = this._buf.readUInt16BE(6)
      if (this._buf[2] !== DEVICE_ADDR || (func !== FUNC_READ && func !== FUNC_ERROR) || dataLen > MAX_DATA_LEN) {
        this._buf = this._buf.subarray(1)
        continue
      }
      const total = dataLen + MIN_FRAME_SIZE
      if (this._buf.length < total) break

      const frame = this._buf.subarray(0, total)
      const crcOk = frame[total - 1] === FRAME_TAIL &&
        frameCrc(frame.subarray(0, total - 3)).equals(frame.subarray(total - 3, total - 1))
      if (!crcOk) {
        this._buf = this._buf.subarray(1)
        continue
      }
      this._buf = this._buf.subarray(total)

      const dp = frame.readUInt16BE(4)
      if (func === FUNC_ERROR) {
        out.push({ dp, error: true })
        continue
      }
      const data = frame.subarray(8, 8 + dataLen)
      if (dp === DP_ANALOG_QUANTITY) {
        const analog = parseAnalogQuantity(data)
        if (analog) out.push({ dp, analog })
      } else if (dp === DP_WARNING_INFO) {
        const warning = parseWarningInfo(data)
        if (warning) out.push({ dp, warning })
      } else if (dp === DP_PRODUCT_INFO) {
        const product = parseProductInfo(data)
        if (product) out.push({ dp, product })
      }
    }
    return out
  }
}

// Bits 7/6 of the first byte: sign and "divide by 10" flag; bits 5-0 of
// the first byte plus all of the second form the magnitude. Used for the
// pack current and (in the new-protocol extension) the balance current.
function readSignedWattCurrent (data, offset) {
  const b0 = data[offset]
  const b1 = data[offset + 1]
  const isNegative = (b0 & 0x80) !== 0
  const hasDecimal = (b0 & 0x40) !== 0
  const raw = b1 | ((b0 & 0x3f) << 8)
  const current = hasDecimal ? raw / 10 : raw
  return isNegative ? -current : current
}

// deciKelvin (0.1 K per count, offset 2730) -> degC
function deciKelvinToC (raw) {
  return (raw - 2730) / 10
}

// DP 0x8C. Returns null if the payload is shorter than its own counts say.
function parseAnalogQuantity (data) {
  if (!data || data.length < 1) return null
  const cellCount = data[0]
  if (data.length < 2 + cellCount * 2) return null
  const temperatureCount = data[1 + cellCount * 2]
  if (temperatureCount < 2) return null
  // cells, temperature count, temperatures, then current, voltage,
  // remaining, full charge, cycles, design capacity, SOC (2 bytes each)
  const baseLen = 1 + cellCount * 2 + 1 + temperatureCount * 2 + 7 * 2
  if (data.length < baseLen) return null

  let off = 0
  const readU16 = () => { const v = data.readUInt16BE(off); off += 2; return v }

  off = 1
  const cellVoltages = []
  for (let i = 0; i < cellCount; i++) cellVoltages.push(readU16() / 1000)
  off++ // temperature count

  const mosTemperatureC = deciKelvinToC(readU16())
  const pcbTemperatureC = deciKelvinToC(readU16())
  const cellTemperaturesC = []
  for (let i = 0; i < temperatureCount - 2; i++) cellTemperaturesC.push(deciKelvinToC(readU16()))

  const current = readSignedWattCurrent(data, off); off += 2
  const packVoltage = readU16() / 100
  const remainingCapacityAh = readU16() / 10
  const fullChargeCapacityAh = readU16() / 10
  const cycles = readU16()
  const designCapacityAh = readU16() / 10
  const soc = readU16()

  const reading = {
    cellVoltages,
    packVoltage,
    current,
    soc,
    fullChargeCapacityAh,
    remainingCapacityAh,
    designCapacityAh,
    cycles,
    mosTemperatureC,
    pcbTemperatureC,
    // SignalK's battery temperature: the hottest cell sensor, as
    // bt-sensors publishes it. Without cell sensors the PCB sensor (inside
    // the battery case) is the closest stand-in; MOSFET heat is load, not
    // battery temperature.
    batteryTemperatureC: cellTemperaturesC.length > 0 ? Math.max(...cellTemperaturesC) : pcbTemperatureC
  }
  if (cellTemperaturesC.length > 0) reading.batteryTemperaturesC = cellTemperaturesC

  // New-protocol extension: SOH, cumulative capacity, remaining time,
  // 3 reserved words, balance current (18 bytes).
  if (data.length - off >= 18) {
    const soh = readU16()
    if (soh <= 100) reading.stateOfHealth = soh
  }

  return reading
}

// Bit names as in wattcycle_ble's models.py (WarningInfo). Register 1
// has the same layout for protections and warnings; register 2 does not.
const STATE_BITS_1 = [
  'cell overcharge',
  'cell overdischarge',
  'total overcharge',
  'total overdischarge',
  'charge overcurrent',
  'discharge overcurrent',
  'hardware',
  'charge voltage high'
]
const STATE_BITS_2 = [
  'charge high temperature',
  'discharge high temperature',
  'charge low temperature',
  'discharge low temperature',
  'MOSFET high temperature',
  'ambient high temperature',
  'ambient low temperature'
]
// Warning register 2 orders bits 4-6 differently from status register 2.
const WARNING_BITS_2 = [
  'charge high temperature',
  'discharge high temperature',
  'charge low temperature',
  'discharge low temperature',
  'ambient high temperature',
  'ambient low temperature',
  'MOSFET high temperature'
]
const FAULT_BITS = ['cell', 'charge MOSFET', 'discharge MOSFET', 'temperature sensor']

function bitsToNames (byte, names) {
  const out = []
  for (let i = 0; i < names.length; i++) {
    if ((byte & (1 << i)) !== 0) out.push(names[i])
  }
  return out
}

// DP 0x8D. Returns null if the payload is shorter than its own counts say.
function parseWarningInfo (data) {
  if (!data || data.length < 1) return null
  const cellCount = data[0]
  if (data.length < 2 + cellCount) return null
  const temperatureCount = data[1 + cellCount]
  if (temperatureCount < 2) return null
  // cell states, temp count, temp states, then 3 current/voltage states,
  // battery mode, status 1-3, reserved, status 5, 2 reserved, warning 1-2,
  // then the balance bitmap
  const fixedLen = 1 + cellCount + 1 + temperatureCount + 13
  const balanceBytes = Math.ceil(cellCount / 8)
  if (data.length < fixedLen + balanceBytes) return null

  let off = 1 + cellCount + 1 + temperatureCount + 4 // skip to status register 1
  const status1 = data[off++]
  const status2 = data[off++]
  off++ // status register 3 (MOSFET/charger state, not a fault)
  off++ // reserved
  const status5 = data[off++]
  off += 2 // reserved
  const warning1 = data[off++]
  const warning2 = data[off++]

  const balancing = []
  for (let i = 0; i < balanceBytes; i++) {
    const byte = data[off++]
    for (let bit = 0; bit < 8 && i * 8 + bit < cellCount; bit++) {
      balancing.push((byte & (1 << bit)) !== 0)
    }
  }

  return {
    protections: [...bitsToNames(status1, STATE_BITS_1), ...bitsToNames(status2, STATE_BITS_2)],
    faults: bitsToNames(status5, FAULT_BITS),
    warnings: [...bitsToNames(warning1, STATE_BITS_1), ...bitsToNames(warning2, WARNING_BITS_2)],
    balancing
  }
}

// DP 0x92: three 20-byte ASCII fields.
function parseProductInfo (data) {
  if (!data || data.length !== 60) return null
  const decode = (slice) => slice.toString('ascii').replace(/\0/g, '').trim()
  return {
    firmwareVersion: decode(data.subarray(0, 20)),
    manufacturer: decode(data.subarray(20, 40)),
    serialNumber: decode(data.subarray(40, 60))
  }
}

module.exports = {
  SERVICE_UUID,
  NOTIFY_CHAR,
  WRITE_CHAR,
  AUTH_CHAR,
  AUTH_KEY,
  FRAME_HEAD,
  FRAME_HEAD_ALT,
  DP_ANALOG_QUANTITY,
  DP_WARNING_INFO,
  DP_PRODUCT_INFO,
  REQUEST_INTERVAL_MS,
  WattcycleFrameAssembler,
  buildRequest,
  parseAnalogQuantity,
  parseWarningInfo,
  parseProductInfo
}
