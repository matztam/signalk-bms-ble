'use strict'

const { test, mock } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

// index.js requires ./lib/bleWorker at module load time; replace it in
// require.cache with a stub before requiring index.js, so tests never spawn
// a real Python subprocess. mock.module (node:test's built-in ES module
// mocking) needs Node 22+; require.cache substitution works from the
// project's minimum supported Node 18, so that's used here instead.
const bleWorkerPath = require.resolve('../lib/bleWorker')

class FakeBleWorker {
  constructor (options) {
    const { onReading } = options
    FakeBleWorker.lastInstance = this
    this.options = options
    this.onReading = onReading
    this.started = false
    this.stopped = false
  }

  start () {
    this.started = true
  }

  stop () {
    this.stopped = true
  }
}

require.cache[bleWorkerPath] = {
  id: bleWorkerPath,
  filename: bleWorkerPath,
  loaded: true,
  exports: FakeBleWorker
}

// Same stubbing approach for lib/bleApiWorker (the app.bleApi-based
// worker, chosen instead of BleWorker when app.bleApi is present - see
// index.js's plugin.start()).
const bleApiWorkerPath = require.resolve('../lib/bleApiWorker')

class FakeBleApiWorker {
  constructor ({ onReading }) {
    FakeBleApiWorker.lastInstance = this
    this.onReading = onReading
    this.started = false
    this.stopped = false
  }

  start () {
    this.started = true
  }

  stop () {
    this.stopped = true
  }
}

require.cache[bleApiWorkerPath] = {
  id: bleApiWorkerPath,
  filename: bleApiWorkerPath,
  loaded: true,
  exports: FakeBleApiWorker
}

const pluginFactory = require('../index')

function createApp ({ bleApi } = {}) {
  const app = {
    debug: mock.fn(),
    error: mock.fn(),
    setPluginStatus: mock.fn(),
    setPluginError: mock.fn(),
    handleMessage: mock.fn()
  }
  if (bleApi) app.bleApi = bleApi
  return app
}

function deltaValues (app) {
  // Flattens every values[] array handed to handleMessage across all calls
  // into a single { path: value } map of the most recent value per path -
  // sufficient for these tests, which only care about the latest publish.
  const out = {}
  for (const call of app.handleMessage.mock.calls) {
    const [, delta] = call.arguments
    for (const update of delta.updates) {
      for (const { path: p, value } of update.values) {
        out[p] = value
      }
    }
  }
  return out
}

test('schema exposes the device list with sane defaults', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  const schema = plugin.schema()

  assert.equal(schema.properties.devices.type, 'array')
  assert.deepEqual(schema.properties.devices.default, [])
  assert.deepEqual(schema.properties.devices.items.required, ['id', 'type', 'address'])
  assert.deepEqual(schema.properties.devices.items.properties.type.enum, ['jk', 'daly', 'wattcycle'])
})

test('start() with no devices reports status and does not spawn a worker', () => {
  const app = createApp()
  const plugin = pluginFactory(app)

  plugin.start({})

  assert.equal(app.setPluginStatus.mock.calls[0].arguments[0], 'No devices configured')
  assert.equal(app.setPluginError.mock.calls.length, 0)
  assert.equal(FakeBleWorker.lastInstance, undefined)
})

test('start() rejects an unknown BMS type without spawning a worker', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  FakeBleWorker.lastInstance = undefined

  plugin.start({ devices: [{ id: 'a', type: 'acme', address: '00:00:00:00:00:00' }] })

  assert.match(app.setPluginError.mock.calls[0].arguments[0], /Unknown BMS type/)
  assert.equal(FakeBleWorker.lastInstance, undefined)
})

test('start() rejects duplicate device ids', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  FakeBleWorker.lastInstance = undefined

  plugin.start({
    devices: [
      { id: 'house1', type: 'jk', address: '11:11:11:11:11:11' },
      { id: 'house1', type: 'daly', address: '22:22:22:22:22:22' }
    ]
  })

  assert.match(app.setPluginError.mock.calls[0].arguments[0], /Duplicate device id/)
  assert.equal(FakeBleWorker.lastInstance, undefined)
})

test('start() with only disabled devices reports status and does not spawn a worker', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  FakeBleWorker.lastInstance = undefined

  plugin.start({ devices: [{ id: 'a', type: 'jk', address: '11:11:11:11:11:11', enabled: false }] })

  assert.equal(app.setPluginStatus.mock.calls[0].arguments[0], 'All configured devices are disabled')
  assert.equal(FakeBleWorker.lastInstance, undefined)
})

test('start() with a valid device spawns and starts the worker', () => {
  const app = createApp()
  const plugin = pluginFactory(app)

  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })

  assert.ok(FakeBleWorker.lastInstance)
  assert.equal(FakeBleWorker.lastInstance.started, true)
})

test('stop() tears down the worker and resets status', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })
  const worker = FakeBleWorker.lastInstance

  plugin.stop()

  assert.equal(worker.stopped, true)
  assert.equal(app.setPluginStatus.mock.calls.at(-1).arguments[0], 'Stopped')
})

test('a reading publishes SOC (scaled to 0-1), voltage, current and cell voltages', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading({
    id: 'house1',
    soc: 78,
    packVoltage: 13.31,
    current: -12.4,
    cellVoltages: [3.325, 3.328, 3.327, 3.33]
  })

  const values = deltaValues(app)
  assert.equal(values['electrical.batteries.house1.capacity.stateOfCharge'], 0.78)
  assert.equal(values['electrical.batteries.house1.voltage'], 13.31)
  assert.equal(values['electrical.batteries.house1.current'], -12.4)
  assert.equal(values['electrical.batteries.house1.cellVoltages.1.voltage'], 3.325)
  assert.equal(values['electrical.batteries.house1.cellVoltages.4.voltage'], 3.33)
})

test('an incomplete reading (missing soc/voltage/current) is not published to SignalK', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading({ id: 'house1', soc: 78 })

  assert.equal(app.handleMessage.mock.calls.length, 0)
})

test('an error reading publishes only reachable = 0, once', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading({ id: 'house1', error: 'implausible reading' })
  FakeBleWorker.lastInstance.onReading({ id: 'house1', error: 'implausible reading' })

  assert.equal(app.handleMessage.mock.calls.length, 1)
  assert.deepEqual(app.handleMessage.mock.calls[0].arguments[1].updates[0].values, [
    { path: 'electrical.batteries.house1.bluetooth.reachable', value: 0 }
  ])
})

test('capacity.actual/remaining convert BMS-reported Ah to joules (Ah * V * 3600)', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading({
    id: 'house1',
    soc: 50,
    packVoltage: 13.3,
    current: 0,
    fullChargeCapacityAh: 105
  })

  const values = deltaValues(app)
  const expectedActualJ = 105 * 13.3 * 3600
  assert.ok(Math.abs(values['electrical.batteries.house1.capacity.actual'] - expectedActualJ) < 1e-6)

  const expectedRemainingJ = 0.5 * 105 * 13.3 * 3600
  assert.ok(Math.abs(values['electrical.batteries.house1.capacity.remaining'] - expectedRemainingJ) < 1e-6)
})

test('capacity.timeRemaining is published while discharging', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading({
    id: 'house1',
    soc: 50,
    packVoltage: 13.3,
    current: -10,
    fullChargeCapacityAh: 100
  })

  const values = deltaValues(app)
  // remaining = 50 Ah, at 10A discharge -> 5h = 18000s
  assert.ok(Math.abs(values['electrical.batteries.house1.capacity.timeRemaining'] - 18000) < 1e-6)
})

test('capacity.timeRemaining is omitted while charging or idle', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading({
    id: 'house1',
    soc: 50,
    packVoltage: 13.3,
    current: 10, // charging
    fullChargeCapacityAh: 100
  })

  const values = deltaValues(app)
  assert.equal('electrical.batteries.house1.capacity.timeRemaining' in values, false)
  // actual/remaining should still be published regardless of charge direction
  assert.ok('electrical.batteries.house1.capacity.actual' in values)
})

test('capacity.timeRemaining is omitted when discharge current is near zero (avoids a meaningless huge value)', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })

  // Technically discharging (current < 0) but small enough to be noise
  // around zero - dividing remainingAh by this would otherwise produce a
  // technically-finite but absurd number of hours.
  FakeBleWorker.lastInstance.onReading({
    id: 'house1',
    soc: 50,
    packVoltage: 13.3,
    current: -0.001,
    fullChargeCapacityAh: 100
  })

  const values = deltaValues(app)
  assert.equal('electrical.batteries.house1.capacity.timeRemaining' in values, false)
  assert.ok('electrical.batteries.house1.capacity.actual' in values)
})

test('capacity fields are omitted entirely when the BMS reports no capacity', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading({ id: 'house1', soc: 50, packVoltage: 13.3, current: -1 })

  const values = deltaValues(app)
  assert.equal('electrical.batteries.house1.capacity.actual' in values, false)
  assert.equal('electrical.batteries.house1.capacity.remaining' in values, false)
  assert.equal('electrical.batteries.house1.capacity.timeRemaining' in values, false)
})

test('publishes electrical.batteries.<id>.temperature in Kelvin from batteryTemperatureC', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading({ id: 'house1', soc: 50, packVoltage: 13.3, current: -1, batteryTemperatureC: 25 })

  const values = deltaValues(app)
  assert.ok(Math.abs(values['electrical.batteries.house1.temperature'] - 298.15) < 1e-9)
})

test('publishes per-sensor battery temperatures when the BMS reports more than one', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'daly', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading({
    id: 'house1',
    soc: 50,
    packVoltage: 13.3,
    current: -1,
    batteryTemperatureC: 25,
    batteryTemperaturesC: [25, 23]
  })

  const values = deltaValues(app)
  assert.ok(Math.abs(values['electrical.batteries.house1.batteryTemperatures.1.temperature'] - 298.15) < 1e-9)
  assert.ok(Math.abs(values['electrical.batteries.house1.batteryTemperatures.2.temperature'] - 296.15) < 1e-9)
})

test('publishes electrical.batteries.<id>.mosTemperature (extension path) in Kelvin from mosTemperatureC', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading({ id: 'house1', soc: 50, packVoltage: 13.3, current: -1, mosTemperatureC: 42.5 })

  const values = deltaValues(app)
  assert.ok(Math.abs(values['electrical.batteries.house1.mosTemperature'] - 315.65) < 1e-9)
})

test('temperature paths are omitted entirely when the BMS reports no temperature fields', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading({ id: 'house1', soc: 50, packVoltage: 13.3, current: -1 })

  const values = deltaValues(app)
  assert.equal('electrical.batteries.house1.temperature' in values, false)
  assert.equal('electrical.batteries.house1.mosTemperature' in values, false)
})

test('current smoothing converges toward a step change rather than jumping instantly', async () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })

  const baseReading = { id: 'house1', soc: 50, packVoltage: 13.3, fullChargeCapacityAh: 100 }

  // First reading seeds the smoother with its own value (no history yet).
  FakeBleWorker.lastInstance.onReading({ ...baseReading, current: -1 })
  const firstValues = deltaValues(app)
  const firstTimeRemaining = firstValues['electrical.batteries.house1.capacity.timeRemaining']
  // remaining = 50Ah, at a fully-settled 1A that would be 50h = 180000s
  assert.ok(Math.abs(firstTimeRemaining - 180000) < 1e-6)

  // A sudden large current step should NOT immediately produce the
  // instantaneous-current time-remaining (5h) - smoothing should still be
  // much closer to the prior value shortly after the step.
  FakeBleWorker.lastInstance.onReading({ ...baseReading, current: -10 })
  const secondValues = deltaValues(app)
  const secondTimeRemaining = secondValues['electrical.batteries.house1.capacity.timeRemaining']
  const instantaneousTimeRemaining = 18000 // 50Ah / 10A * 3600
  assert.ok(
    secondTimeRemaining > instantaneousTimeRemaining * 2,
    `expected smoothed timeRemaining (${secondTimeRemaining}) to still be well above the instantaneous value (${instantaneousTimeRemaining}) immediately after a step change`
  )
})

test('start() uses the Python worker (BleWorker) when app.bleApi is absent', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  FakeBleWorker.lastInstance = undefined
  FakeBleApiWorker.lastInstance = undefined

  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:22:33:44:55:66' }] })

  assert.ok(FakeBleWorker.lastInstance)
  assert.equal(FakeBleWorker.lastInstance.started, true)
  assert.equal(FakeBleApiWorker.lastInstance, undefined)
  assert.match(app.setPluginStatus.mock.calls.at(-1).arguments[0], /Python worker/)
})

test('start() uses the server BLE API worker when app.bleApi is present', () => {
  const app = createApp({ bleApi: { subscribeGATT: mock.fn() } })
  const plugin = pluginFactory(app)
  FakeBleWorker.lastInstance = undefined
  FakeBleApiWorker.lastInstance = undefined

  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:22:33:44:55:66' }] })

  assert.ok(FakeBleApiWorker.lastInstance)
  assert.equal(FakeBleApiWorker.lastInstance.started, true)
  assert.equal(FakeBleWorker.lastInstance, undefined)
  assert.match(app.setPluginStatus.mock.calls.at(-1).arguments[0], /server BLE API/)
})

test('capacity/current-smoothing logic behaves identically via the BLE API worker path', () => {
  const app = createApp({ bleApi: { subscribeGATT: mock.fn() } })
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:22:33:44:55:66' }] })

  FakeBleApiWorker.lastInstance.onReading({
    id: 'house1', soc: 50, packVoltage: 13.3, current: -10, fullChargeCapacityAh: 100
  })

  const values = deltaValues(app)
  assert.ok(Math.abs(values['electrical.batteries.house1.capacity.timeRemaining'] - 18000) < 1e-6)
})

function notifications (app, path) {
  const out = []
  for (const call of app.handleMessage.mock.calls) {
    for (const update of call.arguments[1].updates) {
      for (const v of update.values) if (v.path === path) out.push(v.value)
    }
  }
  return out
}

const wattcycleReading = (extra = {}) => ({
  id: 'lfp1',
  soc: 58,
  packVoltage: 13.17,
  current: -10,
  cellVoltages: [3.294, 3.293, 3.295, 3.29],
  fullChargeCapacityAh: 314,
  remainingCapacityAh: 183.4,
  designCapacityAh: 320,
  cycles: 5,
  stateOfHealth: 97,
  mosTemperatureC: 18.7,
  pcbTemperatureC: 19.8,
  batteryTemperatureC: 17.6,
  batteryTemperaturesC: [17.6, 17.5],
  ...extra
})

test('publishes cycles, SOH, design capacity, board temperature and per-cell balancing when the BMS reports them', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'lfp1', type: 'wattcycle', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading(wattcycleReading({ balancing: [false, true, false, false] }))

  const values = deltaValues(app)
  assert.equal(values['electrical.batteries.lfp1.cycles'], 5)
  assert.equal(values['electrical.batteries.lfp1.capacity.stateOfHealth'], 0.97)
  assert.ok(Math.abs(values['electrical.batteries.lfp1.capacity.nominal'] - 320 * 13.17 * 3600) < 1e-6)
  assert.ok(Math.abs(values['electrical.batteries.lfp1.pcbTemperature'] - (19.8 + 273.15)) < 1e-9)
  assert.equal(values['electrical.batteries.lfp1.cellVoltages.1.balancing'], 0)
  assert.equal(values['electrical.batteries.lfp1.cellVoltages.2.balancing'], 1)
})

test('capacity.remaining uses the BMS-reported remaining Ah where available instead of SOC x capacity', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'lfp1', type: 'wattcycle', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading(wattcycleReading())

  const values = deltaValues(app)
  assert.ok(Math.abs(values['electrical.batteries.lfp1.capacity.remaining'] - 183.4 * 13.17 * 3600) < 1e-6)
  // first reading: smoothed current equals the reading
  assert.ok(Math.abs(values['electrical.batteries.lfp1.capacity.timeRemaining'] - (183.4 / 10) * 3600) < 1e-6)
})

test('JK/Daly readings without the new fields publish none of the new paths', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading({ id: 'house1', soc: 50, packVoltage: 13.3, current: 0, fullChargeCapacityAh: 105 })

  const paths = Object.keys(deltaValues(app))
  for (const p of ['cycles', 'capacity.stateOfHealth', 'capacity.nominal', 'pcbTemperature', 'protectionStatus']) {
    assert.ok(!paths.includes(`electrical.batteries.house1.${p}`), p)
  }
  assert.ok(!paths.some((p) => p.startsWith('notifications.')))
})

test('faults raise an alarm with sound, protections a warn, warnings an alert, none normal - only on change', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'lfp1', type: 'wattcycle', address: '11:11:11:11:11:11' }] })
  const send = (extra) => FakeBleWorker.lastInstance.onReading(wattcycleReading({ protections: [], faults: [], warnings: [], ...extra }))
  const path = 'notifications.electrical.batteries.lfp1.protectionStatus'

  send({})
  send({})
  send({ warnings: ['discharge overcurrent'] })
  send({ protections: ['total overcharge'] })
  send({ protections: ['cell overcharge'], faults: ['charge MOSFET'] })
  send({ protections: ['cell overcharge'], faults: ['charge MOSFET'] })
  send({})

  const sent = notifications(app, path)
  assert.deepEqual(sent.map((n) => n.state), ['normal', 'alert', 'warn', 'alarm', 'normal'])
  assert.deepEqual(sent[1].method, ['visual'])
  assert.deepEqual(sent[2].method, ['visual'])
  assert.deepEqual(sent[3].method, ['visual', 'sound'])
  assert.match(sent[3].message, /protection: cell overcharge; fault: charge MOSFET/)
  assert.deepEqual(deltaValues(app)['electrical.batteries.lfp1.protectionStatus'], { protections: [], faults: [], warnings: [] })
})

test('per-device path overrides replace single paths, with {id}/{batteryID}, {n} and {i} placeholders', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({
    devices: [{
      id: 'LiFePo4-L',
      type: 'wattcycle',
      address: '11:11:11:11:11:11',
      paths: [
        { value: 'cellVoltage', path: 'electrical.batteries.{batteryID}.cell{i}.voltage' },
        { value: 'batteryTemperature', path: 'electrical.batteries.{id}.Temperature{n}' },
        { value: 'cycles', path: '  ' }, // blank: ignored, default kept
        { value: 'nonsense', path: 'x.y' } // unknown value: ignored
      ]
    }]
  })

  FakeBleWorker.lastInstance.onReading(wattcycleReading({ id: 'LiFePo4-L' }))

  const values = deltaValues(app)
  assert.equal(values['electrical.batteries.LiFePo4-L.cell0.voltage'], 3.294)
  assert.equal(values['electrical.batteries.LiFePo4-L.cell3.voltage'], 3.29)
  assert.ok(Math.abs(values['electrical.batteries.LiFePo4-L.Temperature2'] - (17.5 + 273.15)) < 1e-9)
  assert.equal(values['electrical.batteries.LiFePo4-L.cycles'], 5)
  assert.equal(values['electrical.batteries.LiFePo4-L.cellVoltages.1.voltage'], undefined)
  assert.ok(!Object.keys(values).includes('x.y'))
})

test('schema offers every overridable value in the per-device paths list', () => {
  const plugin = pluginFactory(createApp())
  const paths = plugin.schema().properties.devices.items.properties.paths
  assert.equal(paths.type, 'array')
  assert.ok(paths.items.properties.value.enum.includes('cellVoltage'))
  assert.ok(paths.items.properties.value.enum.includes('protectionAlarm'))
  assert.equal(paths.items.properties.value.enum.length, paths.items.properties.value.enumNames.length)
})

test('expired warning info invalidates protection status and balancing and raises an "unavailable" warn', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'lfp1', type: 'wattcycle', address: '11:11:11:11:11:11' }] })

  FakeBleWorker.lastInstance.onReading(wattcycleReading({ protections: ['cell overcharge'], faults: [], warnings: [], balancing: [true, false, false, false] }))
  FakeBleWorker.lastInstance.onReading(wattcycleReading({ warningInfoUnavailable: true }))

  const values = deltaValues(app)
  assert.equal(values['electrical.batteries.lfp1.protectionStatus'], null)
  assert.equal(values['electrical.batteries.lfp1.cellVoltages.1.balancing'], null)
  const sent = notifications(app, 'notifications.electrical.batteries.lfp1.protectionStatus')
  assert.deepEqual(sent.map((n) => n.state), ['warn', 'warn'])
  assert.match(sent[1].message, /unavailable/)
})

test('each device publishes under its own $source (signalk-bms-ble.<id>)', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }, { id: 'house2', type: 'daly', address: '11:11:11:11:11:12' }] })

  FakeBleWorker.lastInstance.onReading({ id: 'house1', soc: 50, packVoltage: 13.3, current: 0 })
  FakeBleWorker.lastInstance.onReading({ id: 'house2', soc: 60, packVoltage: 13.2, current: 0 })

  const updates = app.handleMessage.mock.calls.map((c) => c.arguments[1].updates[0])
  assert.deepEqual([...new Set(updates.map((u) => u.$source))], ['signalk-bms-ble.house1', 'signalk-bms-ble.house2'])
  assert.deepEqual(updates[0].source, { label: 'signalk-bms-ble', src: 'house1' })
})

test('WattCycle frame heads are loaded from and stored in the plugin data directory', () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bms-ble-'))
  try {
    fs.writeFileSync(path.join(dir, 'wattcycle-frame-heads.json'), JSON.stringify({ 'AA:BB:CC:DD:EE:01': 0x1e }))
    const app = createApp()
    app.getDataDirPath = () => dir
    const plugin = pluginFactory(app)
    FakeBleWorker.lastInstance = undefined
    plugin.start({ devices: [{ id: 'lfp1', type: 'wattcycle', address: 'AA:BB:CC:DD:EE:01' }] })

    const worker = FakeBleWorker.lastInstance
    assert.deepEqual(worker.options.wattcycleHeads, { 'AA:BB:CC:DD:EE:01': 0x1e })
    worker.options.onWattcycleHeadConfirmed('AA:BB:CC:DD:EE:02', 0x7e)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'wattcycle-frame-heads.json'), 'utf8')), {
      'AA:BB:CC:DD:EE:01': 0x1e,
      'AA:BB:CC:DD:EE:02': 0x7e
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a missing or unreadable frame-head file just means no remembered heads', () => {
  const app = createApp()
  app.getDataDirPath = () => path.join(require('node:os').tmpdir(), 'bms-ble-does-not-exist-' + process.pid)
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'lfp1', type: 'wattcycle', address: 'AA:BB:CC:DD:EE:01' }] })
  assert.deepEqual(FakeBleWorker.lastInstance.options.wattcycleHeads, {})
})

test('units and descriptions are offered once per path through setDefaultMetadata', async () => {
  const app = createApp()
  app.setDefaultMetadata = mock.fn(async () => true)
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'lfp', type: 'wattcycle', address: 'AA:BB:CC:DD:EE:01', paths: [{ value: 'cellVoltage', path: 'electrical.batteries.{id}.cell{i}.voltage' }] }] })

  const reading = { id: 'lfp', soc: 80, packVoltage: 13.3, current: -2, cellVoltages: [3.3, 3.31], pcbTemperatureC: 30, cycles: 4, protections: [], faults: [], warnings: [] }
  FakeBleWorker.lastInstance.onReading(reading)
  FakeBleWorker.lastInstance.onReading(reading)
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve))

  const calls = app.setDefaultMetadata.mock.calls.map((c) => c.arguments)
  const byPath = Object.fromEntries(calls)
  assert.equal(calls.length, Object.keys(byPath).length, 'each path only once')
  assert.deepEqual(byPath['electrical.batteries.lfp.cell0.voltage'], { units: 'V', description: 'Cell voltage' })
  assert.deepEqual(byPath['electrical.batteries.lfp.voltage'], { units: 'V' })
  assert.deepEqual(byPath['electrical.batteries.lfp.pcbTemperature'], { units: 'K', description: 'BMS board temperature' })
  assert.deepEqual(byPath['electrical.batteries.lfp.cycles'], { description: 'Charge cycles counted by the BMS' })
  assert.equal(Object.keys(byPath).some((p) => p.startsWith('notifications.')), false)
})

test('metadata is skipped on servers without setDefaultMetadata', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })
  assert.doesNotThrow(() => FakeBleWorker.lastInstance.onReading({ id: 'house1', soc: 50, packVoltage: 13.3, current: 0 }))
})

test('reachable is 1 while data arrives and 0 after an error; RSSI is sent on change and cleared when unreachable', () => {
  const app = createApp()
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'lfp', type: 'wattcycle', address: 'AA:BB:CC:DD:EE:01' }] })
  const w = FakeBleWorker.lastInstance
  const sent = () => app.handleMessage.mock.calls.flatMap((c) => c.arguments[1].updates[0].values)
    .filter((v) => v.path.includes('.bluetooth.'))

  w.onReading({ id: 'lfp', soc: 50, packVoltage: 13.3, current: 0, rssi: -80 })
  w.onReading({ id: 'lfp', soc: 50, packVoltage: 13.3, current: 0, rssi: -80 })
  w.onReading({ id: 'lfp', soc: 50, packVoltage: 13.3, current: 0, rssi: -84 })
  w.onReading({ id: 'lfp', error: 'disconnected' })

  assert.deepEqual(sent(), [
    { path: 'electrical.batteries.lfp.bluetooth.rssi', value: -80 },
    { path: 'electrical.batteries.lfp.bluetooth.reachable', value: 1 },
    { path: 'electrical.batteries.lfp.bluetooth.rssi', value: -84 },
    { path: 'electrical.batteries.lfp.bluetooth.reachable', value: 0 },
    { path: 'electrical.batteries.lfp.bluetooth.rssi', value: null }
  ])
})

test('a path set to "-" is not published', () => {
  const app = createApp()
  app.setDefaultMetadata = mock.fn(async () => true)
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'lfp', type: 'wattcycle', address: 'AA:BB:CC:DD:EE:01', paths: [{ value: 'cellBalancing', path: '-' }, { value: 'reachable', path: ' - ' }] }] })

  FakeBleWorker.lastInstance.onReading({ id: 'lfp', soc: 50, packVoltage: 13.3, current: 0, cellVoltages: [3.3], balancing: [true] })
  FakeBleWorker.lastInstance.onReading({ id: 'lfp', error: 'disconnected' })

  const paths = app.handleMessage.mock.calls.flatMap((c) => c.arguments[1].updates[0].values).map((v) => v.path)
  assert.equal(paths.some((p) => p.includes('balancing') || p.includes('reachable') || p === null || p === undefined), false)
  assert.ok(paths.includes('electrical.batteries.lfp.cellVoltages.1.voltage'))
})

test('the schema offers a request interval per device', () => {
  const plugin = pluginFactory(createApp())
  const item = plugin.schema().properties.devices.items.properties
  assert.equal(item.pollInterval.default, 5)
  assert.equal(item.pollInterval.minimum, 1)
  assert.ok(plugin.schema().properties.devices.items.properties.paths.items.properties.value.enum.includes('rssi'))
})

test('metadata calls run one after another', async () => {
  const app = createApp()
  let running = 0
  let maxRunning = 0
  app.setDefaultMetadata = mock.fn(async () => {
    running++
    maxRunning = Math.max(maxRunning, running)
    await new Promise((resolve) => setImmediate(resolve))
    running--
    return true
  })
  const plugin = pluginFactory(app)
  plugin.start({ devices: [{ id: 'house1', type: 'jk', address: '11:11:11:11:11:11' }] })
  FakeBleWorker.lastInstance.onReading({ id: 'house1', soc: 50, packVoltage: 13.3, current: 0, cellVoltages: [3.3, 3.3] })
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(app.setDefaultMetadata.mock.calls.length >= 5)
  assert.equal(maxRunning, 1)
})
