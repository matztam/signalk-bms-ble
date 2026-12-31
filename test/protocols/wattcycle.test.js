'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const wattcycle = require('../../lib/protocols/wattcycle')

// Real device traffic from an XDZN_001_EF2F unit (firmware
// WT12_20004SW10_L447, 4S 314Ah LiFePO4), taken verbatim from
// github.com/qume/wattcycle_ble tests/test_protocol.py (MIT) via
// bt-sensors-plugin-sk's spec/wattcycle_protocol.test.js (MIT).
const SAMPLE_ANALOG = Buffer.from([
  0x7e, 0x00, 0x01, 0x03, 0x00, 0x8c, 0x00, 0x20,
  0x04, 0x0c, 0xde, 0x0c, 0xdd, 0x0c, 0xdf, 0x0c,
  0xda, 0x04, 0x0b, 0x65, 0x0b, 0x70, 0x0b, 0x5a,
  0x0b, 0x5a, 0x40, 0x00, 0x05, 0x25, 0x07, 0x2a,
  0x0c, 0x44, 0x00, 0x05, 0x0c, 0x44, 0x00, 0x3a,
  0x4b, 0x22, 0x0d
])

const SAMPLE_WARNING = Buffer.from([
  0x7e, 0x00, 0x01, 0x03, 0x00, 0x8d, 0x00, 0x18,
  0x04, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x06, 0x01, 0x00, 0x00, 0x18, 0x00, 0x00, 0x00,
  0x1f, 0x91, 0x0d
])

const SAMPLE_PRODUCT = Buffer.from([
  0x7e, 0x00, 0x01, 0x03, 0x00, 0x92, 0x00, 0x3c,
  0x57, 0x54, 0x31, 0x32, 0x5f, 0x32, 0x30, 0x30,
  0x30, 0x34, 0x53, 0x57, 0x31, 0x30, 0x5f, 0x4c,
  0x34, 0x34, 0x37, 0x00, 0x20, 0x20, 0x20, 0x20,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x36, 0x30, 0x30, 0x31, 0x36, 0x30, 0x31, 0x36,
  0x32, 0x30, 0x37, 0x32, 0x37, 0x30, 0x30, 0x30,
  0x31, 0x00, 0x00, 0x00,
  0x52, 0xaa, 0x0d
])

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

// Synthetic CRC-valid response frame (old protocol, VER=0x00), CRC high
// byte first as the real frames above have it.
function buildResponseFrame (payload, { dp = 0x8c, head = 0x7e, func = 0x03 } = {}) {
  const header = Buffer.from([head, 0x00, 0x01, func, (dp >> 8) & 0xff, dp & 0xff])
  const dataLen = Buffer.from([(payload.length >> 8) & 0xff, payload.length & 0xff])
  const withoutCrc = Buffer.concat([header, dataLen, payload])
  const crc = crc16Modbus(withoutCrc)
  return Buffer.concat([withoutCrc, Buffer.from([(crc >> 8) & 0xff, crc & 0xff, 0x0d])])
}

const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16BE(v, 0); return b }

// DATA portion of an Analog Quantity response, field order as in
// wattcycle_ble's parse_analog_quantity().
function buildAnalogQuantityPayload ({
  cellVoltagesMv,
  mosTempDeciK,
  pcbTempDeciK,
  cellTempsDeciK = [],
  currentByte0,
  currentByte1,
  moduleVoltageCv,
  remainingCapacityDah,
  totalCapacityDah,
  cycleNumber = 0,
  designCapacityDah,
  soc,
  extension = null
}) {
  const parts = [Buffer.from([cellVoltagesMv.length]), ...cellVoltagesMv.map(u16)]
  parts.push(Buffer.from([2 + cellTempsDeciK.length]))
  for (const t of [mosTempDeciK, pcbTempDeciK, ...cellTempsDeciK]) parts.push(u16(t))
  parts.push(Buffer.from([currentByte0, currentByte1]))
  for (const v of [moduleVoltageCv, remainingCapacityDah, totalCapacityDah, cycleNumber, designCapacityDah, soc]) parts.push(u16(v))
  if (extension) parts.push(extension)
  return Buffer.concat(parts)
}

const close = (a, b) => Math.abs(a - b) < 1e-9

test('a real captured Analog Quantity frame passes the CRC check and parses completely', () => {
  const frames = new wattcycle.WattcycleFrameAssembler().feed(SAMPLE_ANALOG)
  assert.equal(frames.length, 1)
  const r = frames[0].analog
  assert.deepEqual(r.cellVoltages, [3.294, 3.293, 3.295, 3.29])
  assert.equal(r.packVoltage, 13.17)
  assert.equal(r.current, 0)
  assert.equal(r.soc, 58)
  assert.equal(r.remainingCapacityAh, 183.4)
  assert.equal(r.fullChargeCapacityAh, 314)
  assert.equal(r.designCapacityAh, 314)
  assert.equal(r.cycles, 5)
  assert.ok(close(r.mosTemperatureC, 18.7))
  assert.ok(close(r.pcbTemperatureC, 19.8))
  assert.deepEqual(r.batteryTemperaturesC.map((t) => Math.round(t * 10) / 10), [17.6, 17.6])
  // Hottest cell sensor, not the PCB sensor
  assert.ok(close(r.batteryTemperatureC, 17.6))
  // Old-protocol unit: no SOH extension
  assert.equal(r.stateOfHealth, undefined)
})

test('a real captured Warning Info frame parses with no active alarms and per-cell balancing', () => {
  const frames = new wattcycle.WattcycleFrameAssembler().feed(SAMPLE_WARNING)
  assert.equal(frames.length, 1)
  assert.deepEqual(frames[0].warning, { protections: [], faults: [], warnings: [], balancing: [false, false, false, false] })
})

test('a real captured Product Info frame yields firmware and serial number', () => {
  const frames = new wattcycle.WattcycleFrameAssembler().feed(SAMPLE_PRODUCT)
  assert.equal(frames.length, 1)
  assert.equal(frames[0].product.firmwareVersion, 'WT12_20004SW10_L447')
  assert.equal(frames[0].product.serialNumber, '60016016207270001')
})

test('the CRC goes on the wire high byte first: a real frame with the bytes swapped is rejected', () => {
  const swapped = Buffer.from(SAMPLE_ANALOG)
  const n = swapped.length
  ;[swapped[n - 3], swapped[n - 2]] = [swapped[n - 2], swapped[n - 3]]
  assert.deepEqual(new wattcycle.WattcycleFrameAssembler().feed(swapped), [])
})

test('buildRequest() reproduces the request bytes bt-sensors-plugin-sk sends to real units', () => {
  // bt-sensors' buildReadFrame(0x8c), in use on real hardware
  assert.equal(wattcycle.buildRequest().toString('hex'), '7e000103008c000099420d')
  const alt = wattcycle.buildRequest(wattcycle.DP_WARNING_INFO, wattcycle.FRAME_HEAD_ALT)
  assert.equal(alt[0], 0x1e)
  assert.equal(alt.readUInt16BE(4), 0x8d)
  const crc = crc16Modbus(alt.subarray(0, 8))
  assert.equal(alt.readUInt16BE(8), crc)
  assert.equal(alt[10], 0x0d)
})

test('parses the values posted from real hardware in github.com/matztam/signalk-bms-ble/issues/1', () => {
  // SOC 70%, 0.0A, 13.15V, 4 cells ~3.287V, 69.9/100.0/100.0 Ah,
  // MOS 31.1C / PCB 33.6C / Cell1 30.1C.
  const payload = buildAnalogQuantityPayload({
    cellVoltagesMv: [3286, 3288, 3289, 3287],
    mosTempDeciK: 2730 + 311,
    pcbTempDeciK: 2730 + 336,
    cellTempsDeciK: [2730 + 301],
    currentByte0: 0x00,
    currentByte1: 0x00,
    moduleVoltageCv: 1315,
    remainingCapacityDah: 699,
    totalCapacityDah: 1000,
    designCapacityDah: 1000,
    soc: 70
  })
  const [frame] = new wattcycle.WattcycleFrameAssembler().feed(buildResponseFrame(payload))
  const r = frame.analog
  assert.deepEqual(r.cellVoltages, [3.286, 3.288, 3.289, 3.287])
  assert.equal(r.packVoltage, 13.15)
  assert.equal(r.soc, 70)
  assert.equal(r.fullChargeCapacityAh, 100)
  assert.equal(r.remainingCapacityAh, 69.9)
  assert.ok(close(r.mosTemperatureC, 31.1))
  assert.ok(close(r.pcbTemperatureC, 33.6))
  assert.ok(close(r.batteryTemperatureC, 30.1))
})

test('without cell temperature sensors the PCB sensor stands in for the battery temperature', () => {
  const payload = buildAnalogQuantityPayload({
    cellVoltagesMv: [3300, 3300, 3300, 3300],
    mosTempDeciK: 2730 + 400,
    pcbTempDeciK: 2730 + 250,
    currentByte0: 0x00,
    currentByte1: 0x00,
    moduleVoltageCv: 1320,
    remainingCapacityDah: 800,
    totalCapacityDah: 1000,
    designCapacityDah: 1000,
    soc: 80
  })
  const [frame] = new wattcycle.WattcycleFrameAssembler().feed(buildResponseFrame(payload))
  assert.ok(close(frame.analog.batteryTemperatureC, 25))
  assert.equal(frame.analog.batteryTemperaturesC, undefined)
})

test('parses charging current with the decimal flag and discharging current with the sign bit', () => {
  const base = {
    cellVoltagesMv: [3300, 3300, 3300, 3300],
    mosTempDeciK: 2980,
    pcbTempDeciK: 2980,
    moduleVoltageCv: 1320,
    remainingCapacityDah: 800,
    totalCapacityDah: 1000,
    designCapacityDah: 1000,
    soc: 80
  }
  const feed = (p) => new wattcycle.WattcycleFrameAssembler().feed(buildResponseFrame(buildAnalogQuantityPayload(p)))[0].analog
  assert.ok(close(feed({ ...base, currentByte0: 0x40, currentByte1: 0x7b }).current, 12.3))
  assert.ok(close(feed({ ...base, currentByte0: 0xc0, currentByte1: 0x64 }).current, -10))
  assert.equal(feed({ ...base, currentByte0: 0x80, currentByte1: 0x0a }).current, -10)
})

test('reads SOH from the new-protocol extension', () => {
  const extension = Buffer.concat([u16(97), Buffer.alloc(16)])
  const payload = buildAnalogQuantityPayload({
    cellVoltagesMv: [3300, 3300, 3300, 3300],
    mosTempDeciK: 2980,
    pcbTempDeciK: 2980,
    currentByte0: 0,
    currentByte1: 0,
    moduleVoltageCv: 1320,
    remainingCapacityDah: 800,
    totalCapacityDah: 1000,
    designCapacityDah: 1000,
    soc: 80,
    extension
  })
  const [frame] = new wattcycle.WattcycleFrameAssembler().feed(buildResponseFrame(payload))
  assert.equal(frame.analog.stateOfHealth, 97)
})

test('maps protection, fault and warning bits to names and decodes the balance bitmap', () => {
  // 4 cells, 3 temperature sensors
  const data = Buffer.from([
    4, 0, 0, 0, 0, // cell states
    3, 0, 0, 0, // temperature states
    0, 0, 0, 0, // charge current, voltage, discharge current, battery mode
    0b00000001, // status 1: cell overcharge
    0b00010000, // status 2: MOSFET high temperature
    0, 0, // status 3, reserved
    0b00000010, // status 5: charge MOSFET fault
    0, 0, // reserved
    0b00100000, // warning 1: discharge overcurrent
    0, // warning 2
    0b00000101 // balancing: cells 1 and 3
  ])
  const [frame] = new wattcycle.WattcycleFrameAssembler().feed(buildResponseFrame(data, { dp: 0x8d }))
  assert.deepEqual(frame.warning, {
    protections: ['cell overcharge', 'MOSFET high temperature'],
    faults: ['charge MOSFET'],
    warnings: ['discharge overcurrent'],
    balancing: [true, false, true, false]
  })
})

test('reassembles a frame split across several notifications', () => {
  const assembler = new wattcycle.WattcycleFrameAssembler()
  const chunks = [SAMPLE_ANALOG.subarray(0, 5), SAMPLE_ANALOG.subarray(5, 20), SAMPLE_ANALOG.subarray(20)]
  assert.deepEqual(assembler.feed(chunks[0]), [])
  assert.deepEqual(assembler.feed(chunks[1]), [])
  const frames = assembler.feed(chunks[2])
  assert.equal(frames.length, 1)
  assert.equal(frames[0].analog.soc, 58)
})

test('two frames in one notification are both returned', () => {
  const frames = new wattcycle.WattcycleFrameAssembler().feed(Buffer.concat([SAMPLE_ANALOG, SAMPLE_WARNING]))
  assert.deepEqual(frames.map((f) => f.dp), [0x8c, 0x8d])
})

test('garbage and a false frame head before a real frame are skipped', () => {
  // 0x1e followed by a huge length field must not make the assembler wait
  // for kilobytes and swallow the real frame behind it.
  const junk = Buffer.from([0x00, 0x1e, 0x00, 0x01, 0x03, 0x00, 0x8c, 0xff, 0xff, 0x7e, 0x12])
  const frames = new wattcycle.WattcycleFrameAssembler().feed(Buffer.concat([junk, SAMPLE_ANALOG]))
  assert.equal(frames.length, 1)
  assert.equal(frames[0].analog.soc, 58)
})

test('a frame with an invalid CRC is dropped and the next frame still parses', () => {
  const bad = Buffer.from(SAMPLE_ANALOG)
  bad[12] ^= 0xff
  const frames = new wattcycle.WattcycleFrameAssembler().feed(Buffer.concat([bad, SAMPLE_WARNING]))
  assert.deepEqual(frames.map((f) => f.dp), [0x8d])
})

test('a device error response (function code 0x86) is reported, not parsed', () => {
  const frames = new wattcycle.WattcycleFrameAssembler().feed(buildResponseFrame(Buffer.alloc(0), { func: 0x86 }))
  assert.deepEqual(frames, [{ dp: 0x8c, error: true }])
})

test('a response with the alternative frame head 0x1E is accepted', () => {
  const payload = SAMPLE_ANALOG.subarray(8, SAMPLE_ANALOG.length - 3)
  const frames = new wattcycle.WattcycleFrameAssembler().feed(buildResponseFrame(payload, { head: 0x1e }))
  assert.equal(frames[0].analog.soc, 58)
})

test('a truncated payload is rejected instead of throwing', () => {
  // claims 8 cells but carries only two
  const payload = Buffer.from([8, 0x0c, 0xde, 0x0c, 0xdd])
  assert.deepEqual(new wattcycle.WattcycleFrameAssembler().feed(buildResponseFrame(payload)), [])
  assert.equal(wattcycle.parseWarningInfo(Buffer.from([4, 0, 0])), null)
  assert.equal(wattcycle.parseProductInfo(Buffer.alloc(30)), null)
})

test('AUTH_KEY is the literal "HiLink" bytes required before reads work', () => {
  assert.equal(wattcycle.AUTH_KEY.toString('ascii'), 'HiLink')
})

test('warning register 2 uses its own bit order for the temperature bits (wattcycle_ble models.py)', () => {
  const data = Buffer.from([
    4, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0,
    0, 0b00010000, 0, 0, 0, 0, 0, // status 2 bit 4: MOSFET high temperature
    0, 0b01110000, // warning 2 bits 4-6
    0
  ])
  const [frame] = new wattcycle.WattcycleFrameAssembler().feed(buildResponseFrame(data, { dp: 0x8d }))
  assert.deepEqual(frame.warning.protections, ['MOSFET high temperature'])
  assert.deepEqual(frame.warning.warnings, ['ambient high temperature', 'ambient low temperature', 'MOSFET high temperature'])
})
