'use strict'

const BleWorker = require('./lib/bleWorker')
const BleApiWorker = require('./lib/bleApiWorker')

// Device "type" values this plugin currently understands. Adding a new
// brand/protocol: implement it in lib/protocols/ (see jk.js/daly.js as
// templates) and wire it into lib/bleApiWorker.js's descriptor switch,
// AND in ble_worker.py's PROTOCOLS registry (the Python fallback for
// servers older than 2.31.0 - see plugin.start() below) - then add its
// key + label here so it shows up in the config UI.
const KNOWN_TYPES = {
  jk: 'JK-BMS (JK02 protocol)',
  daly: 'Daly Smart BMS (D2 protocol)',
  // Unverified against real hardware - see lib/protocols/wattcycle.js's
  // top comment and github.com/matztam/signalk-bms-ble/issues/1.
  wattcycle: 'WattCycle/XDZN BMS (WATT protocol) - unverified'
}

module.exports = function (app) {
  const plugin = {
    id: 'signalk-bms-ble',
    name: 'BMS over Bluetooth LE',
    description: 'Reads SOC, voltage, current and cell voltages from JK-BMS and Daly Smart BMS units over Bluetooth LE.'
  }

  let bleWorker = null
  let statusText = ''
  // Last known reading (or error) per device id, shown live on the plugin
  // config page — see plugin.schema() below.
  const lastReadings = new Map()

  // Smoothed current per device id, used only for capacity.timeRemaining
  // (see publishToSignalK below) - the raw instantaneous current is noisy
  // (compressor cycling, brief load spikes), which would otherwise make
  // the reported time-to-empty jump around on every reading even though
  // the underlying situation barely changed. Time-constant exponential
  // moving average rather than a fixed-size window average, since
  // readings arrive at very different rates per protocol (JK free-runs
  // multiple times a second, Daly only every ~5s) - this keeps the
  // effective averaging window in wall-clock time regardless of reading
  // rate.
  const smoothedCurrent = new Map()
  const CURRENT_SMOOTHING_TAU_S = 45

  // Below this, treat the discharge current as noise around zero rather
  // than a real draw - capacity.timeRemaining divides by current, so a
  // smoothed value that's merely very small (not exactly zero) still
  // produces a technically-finite but meaningless result (e.g. hundreds of
  // thousands of hours) instead of being caught by an isFinite check.
  const MIN_DISCHARGE_CURRENT_A = 0.05

  function formatTime (ms) {
    return new Date(ms).toLocaleTimeString('en-GB', { hour12: false })
  }

  function statusIcon (r) {
    if (!r) return '⏳'
    if (r.disabled) return '⏸'
    return r.error ? '⚠' : '✅'
  }

  function formatReading (id, r) {
    if (!r) return `${statusIcon(r)} ${id} — no data yet`
    if (r.disabled) return `${statusIcon(r)} ${id} — disabled`
    if (r.error) return `${statusIcon(r)} ${id} — ${r.error}  (last update ${r.at})`
    const cells = Array.isArray(r.cellVoltages) && r.cellVoltages.length > 0
      ? `\n      cells: ${r.cellVoltages.map((v) => `${v.toFixed(3)} V`).join(', ')}`
      : ''
    const temps = []
    if (Array.isArray(r.batteryTemperaturesC) && r.batteryTemperaturesC.length > 0) {
      temps.push(`battery: ${r.batteryTemperaturesC.map((t) => `${t.toFixed(1)}°C`).join(', ')}`)
    }
    if (typeof r.mosTemperatureC === 'number') temps.push(`MOSFET: ${r.mosTemperatureC.toFixed(1)}°C`)
    const tempsText = temps.length > 0 ? `\n      temp: ${temps.join(', ')}` : ''
    return `${statusIcon(r)} ${id} — ${r.soc}% SOC, ${r.packVoltage.toFixed(2)} V, ${r.current.toFixed(2)} A${cells}${tempsText}\n      (last update ${r.at})`
  }

  // A function (not a static object) so the admin UI re-fetches it on every
  // /plugins request and the live readings shown below stay current.
  plugin.schema = function () {
    const configuredIds = lastReadings.size > 0 ? [...lastReadings.keys()] : []
    const activeIds = configuredIds.filter((id) => !lastReadings.get(id)?.disabled)
    const okCount = activeIds.filter((id) => lastReadings.get(id)?.error === undefined).length
    const disabledCount = configuredIds.length - activeIds.length
    const summary = configuredIds.length === 0
      ? 'No readings yet — start the plugin and wait a few seconds.'
      : `${okCount}/${activeIds.length} device(s) reporting OK` + (disabledCount > 0 ? ` (${disabledCount} disabled)` : '')

    const properties = {
      _liveSummary: {
        type: 'null',
        title: `Live status: ${summary}`
      },
      _statusPageLink: {
        type: 'null',
        title: `Mobile-friendly status page: /${plugin.id}/`
      }
    }

    for (const [id, r] of lastReadings.entries()) {
      properties[`_live_${id}`] = {
        type: 'null',
        title: formatReading(id, r)
      }
    }

    properties.devices = {
      type: 'array',
      title: 'BMS devices',
      description: 'One entry per physical BMS. Find the Bluetooth address with the diagnostic scripts in diag/ (scan.py, then inspect_gatt.py) — the plugin does not auto-discover devices, since multiple BMS of the same brand are indistinguishable by service UUID alone.',
      items: {
        type: 'object',
        required: ['id', 'type', 'address'],
        properties: {
          enabled: {
            type: 'boolean',
            title: 'Enabled',
            description: 'Uncheck to stop polling this device without removing its configuration (e.g. while it\'s out of range).',
            default: true
          },
          id: {
            type: 'string',
            title: 'SignalK battery instance ID',
            description: 'Used as electrical.batteries.<id>.* — e.g. "house1". Must be unique across devices.'
          },
          type: {
            type: 'string',
            title: 'BMS type',
            enum: Object.keys(KNOWN_TYPES),
            enumNames: Object.values(KNOWN_TYPES),
            default: 'jk'
          },
          address: {
            type: 'string',
            title: 'Bluetooth address',
            description: 'e.g. 11:22:33:44:55:66'
          }
        }
      },
      default: []
    }

    return {
      type: 'object',
      description: 'Documentation: see README.md in the plugin folder.',
      properties
    }
  }

  plugin.start = function (options) {
    // Guard against a stray double-start leaking a worker process: if
    // something (SignalK core, a config-save re-trigger, ...) calls
    // start() again without an intervening stop(), make sure the
    // previous worker and its Python child are torn down first rather
    // than orphaning them and losing the reference to stop them later.
    if (bleWorker) {
      app.debug('BLE worker: start() called while already running — stopping previous instance first')
      bleWorker.stop()
      bleWorker = null
    }

    const allDevices = Array.isArray(options.devices) ? options.devices : []

    if (allDevices.length === 0) {
      statusText = 'No devices configured'
      app.setPluginStatus(statusText)
      return
    }

    const unknown = allDevices.filter((d) => !KNOWN_TYPES[d.type])
    if (unknown.length > 0) {
      const msg = `Unknown BMS type(s): ${unknown.map((d) => `${d.id}=${d.type}`).join(', ')}`
      app.setPluginError(msg)
      return
    }

    const seenIds = new Set()
    for (const d of allDevices) {
      if (seenIds.has(d.id)) {
        app.setPluginError(`Duplicate device id "${d.id}" — instance IDs must be unique`)
        return
      }
      seenIds.add(d.id)
    }

    const devices = allDevices.filter((d) => d.enabled !== false)
    const disabled = allDevices.filter((d) => d.enabled === false)
    lastReadings.clear()
    for (const d of disabled) {
      lastReadings.set(d.id, { disabled: true, at: formatTime(Date.now()) })
    }

    if (devices.length === 0) {
      statusText = 'All configured devices are disabled'
      app.setPluginStatus(statusText)
      return
    }

    // Prefer the server-managed BLE API (signalk-server >= 2.31.0):
    // no Python subprocess, no venv setup, no hand-rolled connect
    // locking/watchdog - the server handles discovery, GATT connection
    // lifecycle, and reconnection itself. Falls back to the Python
    // worker (ble_worker.py via BleWorker) on older servers where
    // app.bleApi doesn't exist.
    const usingBleApi = Boolean(app.bleApi)
    const WorkerClass = usingBleApi ? BleApiWorker : BleWorker
    bleWorker = new WorkerClass({
      app,
      devices,
      onReading: (msg) => publishReading(msg)
    })
    bleWorker.start()

    const mode = usingBleApi ? 'server BLE API' : 'Python worker (upgrade signalk-server to >=2.31.0 for the built-in BLE API)'
    statusText = `Running (${mode}) — polling ${devices.length} device(s): ${devices.map((d) => d.id).join(', ')}`
    if (disabled.length > 0) statusText += ` (${disabled.length} disabled: ${disabled.map((d) => d.id).join(', ')})`
    app.setPluginStatus(statusText)
  }

  function publishReading (msg) {
    const { id, error } = msg
    const now = Date.now()
    const at = formatTime(now)

    if (error) {
      app.debug(`${id}: ${error}`)
      lastReadings.set(id, { error, at })
      return
    }

    const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v)
    if (!isFiniteNumber(msg.soc) || !isFiniteNumber(msg.packVoltage) || !isFiniteNumber(msg.current)) {
      const reason = `incomplete reading (soc=${msg.soc}, packVoltage=${msg.packVoltage}, current=${msg.current})`
      app.debug(`${id}: ${reason}`)
      lastReadings.set(id, { error: reason, at })
      return
    }

    lastReadings.set(id, { ...msg, at })
    app.debug(`${id}: ${msg.soc}% SOC, ${msg.packVoltage}V, ${msg.current}A`)

    publishToSignalK(id, msg)
  }

  // Updates and returns the smoothed current for a device. Time-constant
  // EMA: alpha = 1 - exp(-dt/tau), so the effective averaging window
  // stays ~CURRENT_SMOOTHING_TAU_S regardless of how often readings
  // arrive for this particular device/protocol.
  function smoothCurrent (id, current) {
    const now = Date.now()
    const prev = smoothedCurrent.get(id)
    if (!prev) {
      smoothedCurrent.set(id, { value: current, at: now })
      return current
    }
    const dt = (now - prev.at) / 1000
    const alpha = 1 - Math.exp(-dt / CURRENT_SMOOTHING_TAU_S)
    const value = prev.value + alpha * (current - prev.value)
    smoothedCurrent.set(id, { value, at: now })
    return value
  }

  function publishToSignalK (id, msg) {
    const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v)
    const path = `electrical.batteries.${id}`
    const values = [
      // SignalK spec puts state of charge under capacity, not as a
      // top-level battery field - signalk-to-nmea2000 (and other
      // spec-conformant consumers) only pick it up from there.
      { path: `${path}.capacity.stateOfCharge`, value: msg.soc / 100 },
      { path: `${path}.voltage`, value: msg.packVoltage },
      { path: `${path}.current`, value: msg.current }
    ]

    if (Array.isArray(msg.cellVoltages)) {
      msg.cellVoltages.forEach((v, i) => {
        if (isFiniteNumber(v)) values.push({ path: `${path}.cellVoltages.${i + 1}.voltage`, value: v })
      })
    }

    // SignalK's electrical.batteries.<id>.temperature is a single Kelvin
    // value ("Temperature measured within or on the device", the
    // dcQualities definition shared across electrical devices - see
    // schemas/groups/electrical.json in SignalK/specification). The BMS's
    // MOSFET/semiconductor temperature has no standard battery-schema
    // path, so it's published under a plugin-specific extension path
    // instead (mosTemperature) - generic SignalK clients won't render it,
    // but it's there for anyone consuming this plugin's own paths
    // directly. Both are unverified against real hardware (see jk.js's/
    // daly.js's readTempC comments) - added for
    // github.com/matztam/signalk-bms-ble/issues/2, please report back
    // whether the values look right on your device.
    const CELSIUS_TO_KELVIN = 273.15
    if (isFiniteNumber(msg.batteryTemperatureC)) {
      values.push({ path: `${path}.temperature`, value: msg.batteryTemperatureC + CELSIUS_TO_KELVIN })
    }
    if (Array.isArray(msg.batteryTemperaturesC)) {
      msg.batteryTemperaturesC.forEach((t, i) => {
        if (isFiniteNumber(t)) values.push({ path: `${path}.batteryTemperatures.${i + 1}.temperature`, value: t + CELSIUS_TO_KELVIN })
      })
    }
    if (isFiniteNumber(msg.mosTemperatureC)) {
      values.push({ path: `${path}.mosTemperature`, value: msg.mosTemperatureC + CELSIUS_TO_KELVIN })
    }

    // BMS-reported current full-charge capacity (not a fixed nameplate
    // value - drifts with cell aging/calibration, read live from each
    // device; see ble_worker.py). SignalK's capacity.actual/remaining are
    // in joules, so convert Ah -> Wh (x packVoltage) -> J (x3600).
    if (isFiniteNumber(msg.fullChargeCapacityAh) && isFiniteNumber(msg.packVoltage)) {
      const actualJ = msg.fullChargeCapacityAh * msg.packVoltage * 3600
      values.push({ path: `${path}.capacity.actual`, value: actualJ })

      if (isFiniteNumber(msg.soc)) {
        const remainingAh = (msg.soc / 100) * msg.fullChargeCapacityAh
        values.push({ path: `${path}.capacity.remaining`, value: remainingAh * msg.packVoltage * 3600 })

        // Only meaningful while discharging (current < 0, per SignalK's
        // sign convention) - charging or idle has no "time until empty".
        const avgCurrent = isFiniteNumber(msg.current) ? smoothCurrent(id, msg.current) : undefined
        if (isFiniteNumber(avgCurrent) && avgCurrent < -MIN_DISCHARGE_CURRENT_A) {
          const timeRemainingS = (remainingAh / -avgCurrent) * 3600
          values.push({ path: `${path}.capacity.timeRemaining`, value: timeRemainingS })
        }
      }
    }

    app.handleMessage(plugin.id, {
      updates: [
        {
          source: { label: plugin.id },
          values
        }
      ]
    })
  }

  plugin.stop = function () {
    if (bleWorker) {
      bleWorker.stop()
      bleWorker = null
    }
    lastReadings.clear()
    smoothedCurrent.clear()
    statusText = ''
    app.setPluginStatus('Stopped')
  }

  return plugin
}
