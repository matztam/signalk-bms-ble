'use strict'

const { test, mock } = require('node:test')
const assert = require('node:assert/strict')
const BleApiWorker = require('../lib/bleApiWorker')
const jk = require('../lib/protocols/jk')
const daly = require('../lib/protocols/daly')
const wattcycle = require('../lib/protocols/wattcycle')

function createFakeHandle () {
  const handle = {
    connected: true,
    read: mock.fn(async () => Buffer.alloc(0)),
    write: mock.fn(async () => {}),
    close: mock.fn(async () => {}),
    onDisconnect: mock.fn(),
    onConnect: mock.fn()
  }
  return handle
}

function createApp ({ subscribeGATTImpl } = {}) {
  const notificationCallbacks = new Map() // mac -> callback
  const subscribeGATT = mock.fn(async (descriptor, pluginId, callback) => {
    notificationCallbacks.set(descriptor.mac, callback)
    if (subscribeGATTImpl) return subscribeGATTImpl(descriptor, pluginId, callback)
    return createFakeHandle()
  })
  const unsubscribeAdvertisements = mock.fn()
  const onAdvertisement = mock.fn((_pluginId, _callback) => unsubscribeAdvertisements)

  return {
    app: {
      debug: mock.fn(),
      pluginId: 'signalk-bms-ble',
      bleApi: { subscribeGATT, onAdvertisement }
    },
    subscribeGATT,
    onAdvertisement,
    unsubscribeAdvertisements,
    notificationCallbacks
  }
}

test('subscribes to a JK device with the correct descriptor (service, notify, init writes)', async () => {
  const { app, subscribeGATT } = createApp()
  const worker = new BleApiWorker({ app, devices: [{ id: 'house1', type: 'jk', address: '11:22:33:44:55:66' }], onReading: () => {} })

  worker.start()
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(subscribeGATT.mock.calls.length, 1)
  const [descriptor, pluginId] = subscribeGATT.mock.calls[0].arguments
  assert.equal(descriptor.mac, '11:22:33:44:55:66')
  assert.equal(descriptor.service, jk.SERVICE_UUID)
  assert.deepEqual(descriptor.notify, [jk.NOTIFY_CHAR])
  assert.equal(descriptor.init.length, 2)
  assert.equal(descriptor.init[0].uuid, jk.NOTIFY_CHAR)
  // Write-without-response - the server's default (with response) gets
  // "Write not permitted" back from real hardware; see the comment in
  // bleApiWorker.js's descriptor construction.
  assert.equal(descriptor.init[0].withResponse, false)
  assert.equal(descriptor.init[1].withResponse, false)
  assert.equal(pluginId, 'signalk-bms-ble')
})

test('subscribes to a Daly device with a periodic write descriptor', async () => {
  const { app, subscribeGATT } = createApp()
  const worker = new BleApiWorker({ app, devices: [{ id: 'daly1', type: 'daly', address: '11:22:33:44:55:67' }], onReading: () => {} })

  worker.start()
  await new Promise((resolve) => setImmediate(resolve))

  const [descriptor] = subscribeGATT.mock.calls[0].arguments
  assert.equal(descriptor.service, daly.SERVICE_UUID)
  assert.deepEqual(descriptor.notify, [daly.NOTIFY_CHAR])
  assert.equal(descriptor.periodicWrite.length, 1)
  assert.equal(descriptor.periodicWrite[0].uuid, daly.WRITE_CHAR)
  assert.equal(descriptor.periodicWrite[0].intervalMs, daly.REQUEST_INTERVAL_MS)
  assert.equal(descriptor.periodicWrite[0].withResponse, false)
})

// Real captured WattCycle frames - see test/protocols/wattcycle.test.js.
const WATTCYCLE_ANALOG = Buffer.from('7e000103008c0020040cde0cdd0cdf0cda040b650b700b5a0b5a40000525072a0c4400050c44003a4b220d', 'hex')
const WATTCYCLE_WARNING = Buffer.from('7e000103008d00180400000000040000000000000000000006010000180000001f910d', 'hex')
const WATTCYCLE_PRODUCT = Buffer.from('7e0001030092003c575431325f3230303034535731305f4c343437002020202000000000000000000000000000000000363030313630313632303732373030303100000052aa0d', 'hex')

const flush = () => new Promise((resolve) => setImmediate(resolve))

function wattcycleSetup () {
  const handles = []
  const setup = createApp({
    subscribeGATTImpl: async () => {
      const h = createFakeHandle()
      handles.push(h)
      return h
    }
  })
  const readings = []
  const worker = new BleApiWorker({ app: setup.app, devices: [{ id: 'wattcycle1', type: 'wattcycle', address: '11:22:33:44:55:68' }], onReading: (msg) => readings.push(msg) })
  const notify = (data) => setup.notificationCallbacks.get('11:22:33:44:55:68')(wattcycle.NOTIFY_CHAR, data)
  return { ...setup, handles, readings, worker, notify }
}

test('subscribes to a WattCycle device without init writes and with a periodic 0x8C request', async () => {
  const { subscribeGATT, worker } = wattcycleSetup()
  worker.start()
  await flush()

  const [descriptor] = subscribeGATT.mock.calls[0].arguments
  assert.equal(descriptor.service, wattcycle.SERVICE_UUID)
  assert.deepEqual(descriptor.notify, [wattcycle.NOTIFY_CHAR])
  // Auth is not an init write: the server would send it before enabling
  // notifications - see bleApiWorker.js.
  assert.equal(descriptor.init, undefined)
  assert.equal(descriptor.periodicWrite.length, 1)
  assert.equal(descriptor.periodicWrite[0].uuid, wattcycle.WRITE_CHAR)
  assert.equal(descriptor.periodicWrite[0].data, wattcycle.buildRequest(wattcycle.DP_ANALOG_QUANTITY, wattcycle.FRAME_HEAD).toString('hex'))
  assert.equal(descriptor.periodicWrite[0].intervalMs, wattcycle.REQUEST_INTERVAL_MS)
  assert.equal(descriptor.periodicWrite[0].withResponse, false)
  await worker.stop()
})

test('WattCycle: auth is written after subscribing (notifications on), then product info is requested', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { handles, worker } = wattcycleSetup()
  worker.start()
  await flush()

  const write = handles[0].write
  assert.equal(write.mock.calls.length, 1)
  assert.deepEqual(write.mock.calls[0].arguments, [wattcycle.AUTH_CHAR, wattcycle.AUTH_KEY, true])

  t.mock.timers.tick(500)
  await flush()
  assert.equal(write.mock.calls.length, 2)
  assert.deepEqual(write.mock.calls[1].arguments, [wattcycle.WRITE_CHAR, wattcycle.buildRequest(wattcycle.DP_PRODUCT_INFO), false])
  await worker.stop()
})

test('WattCycle: a rejected acknowledged auth write is retried without response', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { handles, worker } = wattcycleSetup()
  worker.start()
  await flush()
  // The first handle's write() was already called; make a reconnect use a
  // failing one instead.
  const h = handles[0]
  h.write = mock.fn(async (_uuid, _data, withResponse) => {
    if (withResponse) throw new Error('Write not permitted')
  })
  const onConnect = h.onConnect.mock.calls[0].arguments[0]
  onConnect()
  await flush()
  assert.deepEqual(h.write.mock.calls.map((c) => [c.arguments[0], c.arguments[2]]), [
    [wattcycle.AUTH_CHAR, true],
    [wattcycle.AUTH_CHAR, false]
  ])
  await worker.stop()
})

test('WattCycle: each analog answer is published and followed by a 0x8D request; warning and product info are merged in', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { handles, readings, worker, notify } = wattcycleSetup()
  worker.start()
  await flush()
  t.mock.timers.tick(500)
  await flush()
  const write = handles[0].write
  const writesBefore = write.mock.calls.length

  notify(WATTCYCLE_PRODUCT)
  notify(WATTCYCLE_ANALOG.subarray(0, 20))
  notify(WATTCYCLE_ANALOG.subarray(20))
  await flush()
  assert.equal(readings.length, 1)
  assert.equal(readings[0].soc, 58)
  assert.equal(readings[0].cycles, 5)
  assert.equal(readings[0].deviceInfo.firmwareVersion, 'WT12_20004SW10_L447')
  assert.equal(readings[0].protections, undefined)
  assert.equal(write.mock.calls.length, writesBefore + 1)
  assert.deepEqual(write.mock.calls[writesBefore].arguments, [wattcycle.WRITE_CHAR, wattcycle.buildRequest(wattcycle.DP_WARNING_INFO), false])

  notify(WATTCYCLE_WARNING)
  notify(WATTCYCLE_ANALOG)
  await flush()
  assert.equal(readings.length, 2)
  assert.deepEqual(readings[1].protections, [])
  assert.deepEqual(readings[1].balancing, [false, false, false, false])
  await worker.stop()
})

test('WattCycle: a connection with no valid frame switches the frame head for the next attempt', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  const { subscribeGATT, worker } = wattcycleSetup()
  worker.start()
  await flush()

  const headOf = (call) => Buffer.from(subscribeGATT.mock.calls[call].arguments[0].periodicWrite[0].data, 'hex')[0]
  assert.equal(headOf(0), 0x7e)
  for (let i = 0; i < 5; i++) t.mock.timers.tick(5000)
  await flush()
  assert.equal(subscribeGATT.mock.calls.length, 2)
  assert.equal(headOf(1), 0x1e)
  for (let i = 0; i < 5; i++) t.mock.timers.tick(5000)
  await flush()
  assert.equal(headOf(2), 0x7e)
  await worker.stop()
})

test('WattCycle: a frame head that answered once is kept when the connection later goes quiet', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  const { subscribeGATT, worker, notify } = wattcycleSetup()
  worker.start()
  await flush()
  notify(WATTCYCLE_ANALOG)
  for (let i = 0; i < 5; i++) t.mock.timers.tick(5000)
  await flush()
  assert.equal(subscribeGATT.mock.calls.length, 2)
  assert.equal(Buffer.from(subscribeGATT.mock.calls[1].arguments[0].periodicWrite[0].data, 'hex')[0], 0x7e)
  await worker.stop()
})

test('a JK notification chunk is parsed and forwards a reading via onReading', async () => {
  const { app, notificationCallbacks } = createApp()
  const readings = []
  const worker = new BleApiWorker({ app, devices: [{ id: 'house1', type: 'jk', address: '11:22:33:44:55:66' }], onReading: (msg) => readings.push(msg) })

  worker.start()
  await new Promise((resolve) => setImmediate(resolve))

  // Build a minimal valid JK cell-info frame the same way the jk.test.js
  // suite does, inline here to keep this test self-contained.
  const INFO_FRAME_LEN = 300
  const FIELD_OFFSET = 32
  const frame = Buffer.alloc(INFO_FRAME_LEN)
  frame.writeUInt8(0x55, 0)
  frame.writeUInt8(0xaa, 1)
  frame.writeUInt8(0xeb, 2)
  frame.writeUInt8(0x90, 3)
  frame.writeUInt8(0x02, 4)
  frame.writeUInt16LE(3300, 6)
  frame.writeUInt32LE(13200, 118 + FIELD_OFFSET)
  frame.writeInt32LE(-1000, 126 + FIELD_OFFSET)
  frame.writeUInt8(60, 141 + FIELD_OFFSET)
  frame.writeUInt32LE(100000, 146 + FIELD_OFFSET)
  let s = 0
  for (const b of frame.subarray(0, INFO_FRAME_LEN - 1)) s = (s + b) & 0xff
  frame.writeUInt8(s, INFO_FRAME_LEN - 1)

  const callback = notificationCallbacks.get('11:22:33:44:55:66')
  callback(jk.NOTIFY_CHAR, frame)

  assert.equal(readings.length, 1)
  assert.equal(readings[0].id, 'house1')
  assert.equal(readings[0].soc, 60)
  assert.equal(readings[0].packVoltage, 13.2)
})

test('an implausible reading is reported as an error instead of published', async () => {
  const { app, notificationCallbacks } = createApp()
  const readings = []
  const worker = new BleApiWorker({ app, devices: [{ id: 'daly1', type: 'daly', address: '11:22:33:44:55:67' }], onReading: (msg) => readings.push(msg) })

  worker.start()
  await new Promise((resolve) => setImmediate(resolve))

  function crc16Modbus (data) {
    let crc = 0xffff
    for (const b of data) {
      crc ^= b
      for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1
    }
    return crc & 0xffff
  }
  const payload = Buffer.alloc(0x3e * 2)
  payload.writeUInt16BE(2500, 0x2a * 2) // SOC = 250% - implausible
  const withoutCrc = Buffer.concat([Buffer.from([0xd2, 0x03, payload.length]), payload])
  const crc = crc16Modbus(withoutCrc)
  const frame = Buffer.concat([withoutCrc, Buffer.from([crc & 0xff, (crc >> 8) & 0xff])])

  const callback = notificationCallbacks.get('11:22:33:44:55:67')
  callback(daly.NOTIFY_CHAR, frame)

  assert.equal(readings.length, 1)
  assert.equal(readings[0].id, 'daly1')
  assert.match(readings[0].error, /implausible reading/)
})

test('subscribeGATT failure is reported via onReading as an error, then retried', async () => {
  const { app } = createApp({ subscribeGATTImpl: async () => { throw new Error('device not found') } })
  const readings = []
  const worker = new BleApiWorker({ app, devices: [{ id: 'house1', type: 'jk', address: '11:22:33:44:55:66' }], onReading: (msg) => readings.push(msg) })

  worker.start()
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(readings.length, 1)
  assert.equal(readings[0].id, 'house1')
  assert.match(readings[0].error, /device not found/)

  // stop() must cancel the pending retry-backoff wait immediately, both so
  // the plugin actually stops promptly and so this test doesn't keep the
  // process alive for RETRY_DELAY_MS.
  await worker.stop()
})

test('a permanently failing subscribeGATT is retried, not given up on', async () => {
  let attempts = 0
  const { app } = createApp({
    subscribeGATTImpl: async () => {
      attempts++
      throw new Error('No provider with GATT support and available slots can see 11:22:33:44:55:66')
    }
  })
  const readings = []
  const worker = new BleApiWorker({ app, devices: [{ id: 'house1', type: 'jk', address: '11:22:33:44:55:66' }], onReading: (msg) => readings.push(msg) })

  worker.start()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(attempts, 1)

  // Force the retry backoff to elapse immediately instead of waiting out
  // the real RETRY_DELAY_MS, by resolving the worker's own pending timer.
  for (const entry of worker._retryTimers) entry.clear()
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(attempts, 2)
  assert.equal(readings.length, 2)

  await worker.stop()
})

test('stop() closes all open GATT handles', async () => {
  const handle = createFakeHandle()
  const { app } = createApp({ subscribeGATTImpl: async () => handle })
  const worker = new BleApiWorker({ app, devices: [{ id: 'house1', type: 'jk', address: '11:22:33:44:55:66' }], onReading: () => {} })

  worker.start()
  await new Promise((resolve) => setImmediate(resolve))
  await worker.stop()

  assert.equal(handle.close.mock.calls.length, 1)
})

test('an unknown device type is skipped without calling subscribeGATT', async () => {
  const { app, subscribeGATT } = createApp()
  const worker = new BleApiWorker({ app, devices: [{ id: 'mystery1', type: 'acme', address: '11:22:33:44:55:99' }], onReading: () => {} })

  worker.start()
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(subscribeGATT.mock.calls.length, 0)
})

test('start() subscribes to the advertisement stream so the server\'s device table gets populated', async () => {
  // Without an onAdvertisement() subscriber, signalk-server's local BLE
  // provider discards every advertisement it sees instead of recording it
  // (LocalBLEProvider.emitDeviceAdvertisement bails out early when there
  // are no subscribers) - so subscribeGATT() would otherwise fail forever
  // with "No provider ... can see <mac>" even for a device that's right
  // there and discoverable. We don't care about the advertisement payload
  // itself, only that subscribing keeps the device table populated.
  const { app, onAdvertisement } = createApp()
  const worker = new BleApiWorker({ app, devices: [{ id: 'house1', type: 'jk', address: '11:22:33:44:55:66' }], onReading: () => {} })

  worker.start()

  assert.equal(onAdvertisement.mock.calls.length, 1)
  assert.equal(onAdvertisement.mock.calls[0].arguments[0], 'signalk-bms-ble')
})

test('stop() unsubscribes from the advertisement stream', async () => {
  const { app, unsubscribeAdvertisements } = createApp()
  const worker = new BleApiWorker({ app, devices: [{ id: 'house1', type: 'jk', address: '11:22:33:44:55:66' }], onReading: () => {} })

  worker.start()
  await new Promise((resolve) => setImmediate(resolve))
  await worker.stop()

  assert.equal(unsubscribeAdvertisements.mock.calls.length, 1)
})

test('subscribeGATT failing with "No provider ... can see" repeatedly past the threshold gets a stale-connection hint appended', async () => {
  const { app } = createApp({
    subscribeGATTImpl: async () => {
      throw new Error('No provider with GATT support and available slots can see 11:22:33:44:55:66')
    }
  })
  const readings = []
  const worker = new BleApiWorker({ app, devices: [{ id: 'house1', type: 'jk', address: '11:22:33:44:55:66' }], onReading: (msg) => readings.push(msg) })

  worker.start()
  await new Promise((resolve) => setImmediate(resolve))

  // Drive 12 consecutive failures (STALE_CONNECTION_HINT_THRESHOLD) by
  // forcing each retry backoff to elapse immediately.
  for (let i = 0; i < 11; i++) {
    for (const entry of worker._retryTimers) entry.clear()
    await new Promise((resolve) => setImmediate(resolve))
  }

  assert.equal(readings.length, 12)
  // Only the 12th failure should carry the hint - not every one of them.
  for (let i = 0; i < 11; i++) {
    assert.doesNotMatch(readings[i].error, /stale connection/)
  }
  assert.match(readings[11].error, /device not seen for over a minute/)
  assert.match(readings[11].error, /bluetoothctl disconnect 11:22:33:44:55:66/)

  await worker.stop()
})

test('a successful connection after "not seen" failures resets the streak, so the hint only fires on a fresh run of failures', async () => {
  let shouldFail = true
  const { app } = createApp({
    subscribeGATTImpl: async () => {
      if (shouldFail) throw new Error('No provider with GATT support and available slots can see 11:22:33:44:55:66')
      return createFakeHandle()
    }
  })
  const readings = []
  const worker = new BleApiWorker({ app, devices: [{ id: 'house1', type: 'jk', address: '11:22:33:44:55:66' }], onReading: (msg) => readings.push(msg) })

  worker.start()
  await new Promise((resolve) => setImmediate(resolve))

  for (let i = 0; i < 4; i++) {
    for (const entry of worker._retryTimers) entry.clear()
    await new Promise((resolve) => setImmediate(resolve))
  }
  shouldFail = false
  for (const entry of worker._retryTimers) entry.clear()
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(readings.filter((r) => /stale connection/.test(r.error || '')).length, 0)

  await worker.stop()
})

test('a connection that stops delivering notifications is force-reconnected after the data timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] })

  let subscribeCalls = 0
  const handles = []
  const { app } = createApp({
    subscribeGATTImpl: async () => {
      subscribeCalls++
      const h = createFakeHandle()
      handles.push(h)
      return h
    }
  })
  const readings = []
  const worker = new BleApiWorker({ app, devices: [{ id: 'house1', type: 'jk', address: '11:22:33:44:55:66' }], onReading: (msg) => readings.push(msg) })

  worker.start()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(subscribeCalls, 1)

  // No notifications ever arrive on this connection. Advance past
  // DATA_TIMEOUT_MS (20000ms); the watchdog checks every
  // min(DATA_TIMEOUT_MS, 5000)ms.
  t.mock.timers.tick(5000)
  t.mock.timers.tick(5000)
  t.mock.timers.tick(5000)
  t.mock.timers.tick(5000)
  t.mock.timers.tick(5000)
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(handles[0].close.mock.calls.length, 1)
  assert.equal(subscribeCalls, 2)
  assert.ok(readings.some((r) => /no data for/.test(r.error || '')))

  await worker.stop()
})

test('notifications reset the data-timeout watchdog, so an active connection is never force-reconnected', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] })

  const { app, notificationCallbacks } = createApp()
  const worker = new BleApiWorker({ app, devices: [{ id: 'daly1', type: 'daly', address: '11:22:33:44:55:67' }], onReading: () => {} })

  worker.start()
  await new Promise((resolve) => setImmediate(resolve))

  function crc16Modbus (data) {
    let crc = 0xffff
    for (const b of data) {
      crc ^= b
      for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1
    }
    return crc & 0xffff
  }
  const payload = Buffer.alloc(0x3e * 2)
  const withoutCrc = Buffer.concat([Buffer.from([0xd2, 0x03, payload.length]), payload])
  const crc = crc16Modbus(withoutCrc)
  const frame = Buffer.concat([withoutCrc, Buffer.from([crc & 0xff, (crc >> 8) & 0xff])])
  const callback = notificationCallbacks.get('11:22:33:44:55:67')

  // A notification every 5s (faster than the 5s watchdog check interval
  // and well under the 20s timeout) should keep the connection alive
  // indefinitely.
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(5000)
    callback(daly.NOTIFY_CHAR, frame)
  }
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(app.bleApi.subscribeGATT.mock.calls.length, 1)

  await worker.stop()
})

test('WattCycle: a confirmed frame head is kept even if a later connection gets no frame at all', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  const { subscribeGATT, worker, notify } = wattcycleSetup()
  worker.start()
  await flush()
  notify(WATTCYCLE_ANALOG)
  // two silent connections in a row
  for (let i = 0; i < 10; i++) t.mock.timers.tick(5000)
  await flush()
  for (let i = 0; i < 5; i++) t.mock.timers.tick(5000)
  await flush()
  assert.ok(subscribeGATT.mock.calls.length >= 3)
  for (const call of subscribeGATT.mock.calls) {
    assert.equal(Buffer.from(call.arguments[0].periodicWrite[0].data, 'hex')[0], 0x7e)
  }
  await worker.stop()
})

test('WattCycle: an auth sequence from an earlier connection does not send on a reconnect of the same handle', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { handles, worker } = wattcycleSetup()
  worker.start()
  await flush()
  const h = handles[0]
  const onDisconnect = h.onDisconnect.mock.calls[0].arguments[0]
  const onConnect = h.onConnect.mock.calls[0].arguments[0]
  // drop and reconnect while the first auth is still in its 500 ms wait
  t.mock.timers.tick(200)
  onDisconnect()
  onConnect()
  await flush()
  t.mock.timers.tick(300) // first wait done, second still running
  await flush()
  const productRequests = () => h.write.mock.calls.filter((c) => c.arguments[1].equals?.(wattcycle.buildRequest(wattcycle.DP_PRODUCT_INFO))).length
  assert.equal(productRequests(), 0)
  t.mock.timers.tick(200)
  await flush()
  assert.equal(productRequests(), 1)
  await worker.stop()
})

test('WattCycle: warning info that stopped arriving is flagged on the next reading instead of reused', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { readings, worker, notify } = wattcycleSetup()
  worker.start()
  await flush()
  notify(WATTCYCLE_WARNING)
  notify(WATTCYCLE_ANALOG)
  assert.deepEqual(readings.at(-1).protections, [])
  t.mock.timers.tick(3 * wattcycle.REQUEST_INTERVAL_MS + 1)
  notify(WATTCYCLE_ANALOG)
  assert.equal(readings.at(-1).protections, undefined)
  assert.equal(readings.at(-1).warningInfoUnavailable, true)
  await worker.stop()
})

function wattcycleSetupWith (options) {
  const setup = createApp()
  const confirmed = []
  const worker = new BleApiWorker({
    app: setup.app,
    devices: [{ id: 'wattcycle1', type: 'wattcycle', address: '11:22:33:44:55:68' }],
    onReading: () => {},
    onWattcycleHeadConfirmed: (mac, head) => confirmed.push([mac, head]),
    ...options
  })
  const notify = (data) => setup.notificationCallbacks.get('11:22:33:44:55:68')(wattcycle.NOTIFY_CHAR, data)
  const headOf = (call) => Buffer.from(setup.subscribeGATT.mock.calls[call].arguments[0].periodicWrite[0].data, 'hex')[0]
  return { ...setup, worker, notify, headOf, confirmed }
}

test('WattCycle: a remembered frame head is tried first', async () => {
  const { worker, headOf, notify, confirmed } = wattcycleSetupWith({ wattcycleHeads: { '11:22:33:44:55:68': 0x1e } })
  worker.start()
  await flush()
  assert.equal(headOf(0), 0x1e)
  notify(WATTCYCLE_ANALOG)
  // already remembered: nothing new to store
  assert.deepEqual(confirmed, [])
  await worker.stop()
})

test('WattCycle: a newly confirmed frame head is reported once for storing', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  const { worker, notify, confirmed } = wattcycleSetupWith({})
  worker.start()
  await flush()
  for (let i = 0; i < 5; i++) t.mock.timers.tick(5000)
  await flush()
  notify(WATTCYCLE_ANALOG)
  notify(WATTCYCLE_ANALOG)
  assert.deepEqual(confirmed, [['11:22:33:44:55:68', 0x1e]])
  await worker.stop()
})

test('WattCycle: a remembered head that no longer answers is still switched by the watchdog', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  const { worker, headOf } = wattcycleSetupWith({ wattcycleHeads: { '11:22:33:44:55:68': 0x1e } })
  worker.start()
  await flush()
  for (let i = 0; i < 5; i++) t.mock.timers.tick(5000)
  await flush()
  assert.equal(headOf(0), 0x1e)
  assert.equal(headOf(1), 0x7e)
  await worker.stop()
})

test('WattCycle: invalid remembered heads are ignored', async () => {
  const { worker, headOf } = wattcycleSetupWith({ wattcycleHeads: { '11:22:33:44:55:68': 0x42 } })
  worker.start()
  await flush()
  assert.equal(headOf(0), 0x7e)
  await worker.stop()
})

test('pollInterval sets the request interval of polled devices and stretches the data timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  const { app, subscribeGATT } = createApp()
  const readings = []
  const worker = new BleApiWorker({
    app,
    devices: [
      { id: 'w', type: 'wattcycle', address: '11:22:33:44:55:70', pollInterval: 30 },
      { id: 'd', type: 'daly', address: '11:22:33:44:55:71', pollInterval: 0.2 }
    ],
    onReading: (r) => readings.push(r)
  })
  worker.start()
  await flush()
  const byMac = Object.fromEntries(subscribeGATT.mock.calls.map((c) => [c.arguments[0].mac, c.arguments[0]]))
  assert.equal(byMac['11:22:33:44:55:70'].periodicWrite[0].intervalMs, 30000)
  // clamped to the 1 s minimum
  assert.equal(byMac['11:22:33:44:55:71'].periodicWrite[0].intervalMs, 1000)

  // 30 s interval: 3 x 30 s + 5 s = 95 s before the watchdog gives up
  for (let i = 0; i < 18; i++) t.mock.timers.tick(5000)
  await flush()
  assert.equal(readings.some((r) => r.id === 'w' && /no data/.test(r.error ?? '')), false)
  for (let i = 0; i < 2; i++) t.mock.timers.tick(5000)
  await flush()
  assert.ok(readings.some((r) => r.id === 'w' && r.error === 'no data for 95000ms, reconnecting'))
  await worker.stop()
})

test('without pollInterval the protocol default and the 20 s timeout apply', async () => {
  const { app, subscribeGATT } = createApp()
  const worker = new BleApiWorker({ app, devices: [{ id: 'w', type: 'wattcycle', address: '11:22:33:44:55:72' }], onReading: () => {} })
  worker.start()
  await flush()
  assert.equal(subscribeGATT.mock.calls[0].arguments[0].periodicWrite[0].intervalMs, wattcycle.REQUEST_INTERVAL_MS)
  await worker.stop()
})

test('readings carry the RSSI from the server device table, 0 placeholders ignored', async () => {
  const setup = createApp()
  let rssi = -77
  setup.app.bleApi.getDevice = mock.fn(async () => ({ mac: '11:22:33:44:55:73', rssi }))
  const readings = []
  const worker = new BleApiWorker({ app: setup.app, devices: [{ id: 'w', type: 'wattcycle', address: '11:22:33:44:55:73' }], onReading: (r) => readings.push(r) })
  worker.start()
  await flush()
  const notify = (data) => setup.notificationCallbacks.get('11:22:33:44:55:73')(wattcycle.NOTIFY_CHAR, data)
  notify(WATTCYCLE_ANALOG)
  await flush()
  notify(WATTCYCLE_ANALOG)
  await flush()
  rssi = 0
  notify(WATTCYCLE_ANALOG)
  await flush()
  notify(WATTCYCLE_ANALOG)
  const analog = readings.filter((r) => r.packVoltage !== undefined)
  assert.equal(analog[0].rssi, undefined)
  assert.equal(analog[1].rssi, -77)
  assert.equal(analog[2].rssi, -77)
  assert.equal(analog[3].rssi, undefined)
  assert.equal(setup.app.bleApi.getDevice.mock.calls[0].arguments[0], '11:22:33:44:55:73')
  await worker.stop()
})

test('WattCycle: warning info never answered on a connection counts as unavailable after the expiry', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  const setup = createApp()
  const readings = []
  const worker = new BleApiWorker({ app: setup.app, devices: [{ id: 'w', type: 'wattcycle', address: '11:22:33:44:55:74' }], onReading: (r) => readings.push(r) })
  worker.start()
  await flush()
  const notify = (data) => setup.notificationCallbacks.get('11:22:33:44:55:74')(wattcycle.NOTIFY_CHAR, data)
  notify(WATTCYCLE_ANALOG)
  // first reading: no 0x8D answer can exist yet
  assert.equal(readings.at(-1).warningInfoUnavailable, undefined)
  t.mock.timers.tick(5000)
  notify(WATTCYCLE_ANALOG)
  assert.equal(readings.at(-1).warningInfoUnavailable, undefined)
  t.mock.timers.tick(11000)
  notify(WATTCYCLE_ANALOG)
  assert.equal(readings.at(-1).warningInfoUnavailable, true)
  notify(WATTCYCLE_WARNING)
  notify(WATTCYCLE_ANALOG)
  assert.equal(readings.at(-1).warningInfoUnavailable, undefined)
  assert.ok(Array.isArray(readings.at(-1).protections))
  await worker.stop()
})

test('WattCycle: bytes that are no valid frame do not hold off the watchdog and head switch', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  const setup = createApp()
  const readings = []
  const worker = new BleApiWorker({ app: setup.app, devices: [{ id: 'w', type: 'wattcycle', address: '11:22:33:44:55:75' }], onReading: (r) => readings.push(r) })
  worker.start()
  await flush()
  const notify = (data) => setup.notificationCallbacks.get('11:22:33:44:55:75')(wattcycle.NOTIFY_CHAR, data)
  for (let i = 0; i < 6; i++) {
    notify(Buffer.from('0102030405', 'hex'))
    t.mock.timers.tick(5000)
  }
  await flush()
  assert.ok(readings.some((r) => /no data/.test(r.error ?? '')))
  const head = Buffer.from(setup.subscribeGATT.mock.calls[1].arguments[0].periodicWrite[0].data, 'hex')[0]
  assert.equal(head, 0x1e)
  await worker.stop()
})
