'use strict'

const fs = require('node:fs')
const path = require('node:path')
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

// Default SignalK path for every value this plugin publishes. {id} is the
// device's instance id, {n} the 1-based and {i} the 0-based index of a
// cell or sensor. Each device can replace any of them (schema "paths"
// below), e.g. to keep the paths another plugin used, so dashboards and
// loggers keep working after a switch. Units never change: they are
// always the SignalK ones listed here.
const PATHS = {
  stateOfCharge: { title: 'State of charge (ratio)', default: 'electrical.batteries.{id}.capacity.stateOfCharge', units: 'ratio' },
  voltage: { title: 'Pack voltage (V)', default: 'electrical.batteries.{id}.voltage', units: 'V' },
  current: { title: 'Current (A)', default: 'electrical.batteries.{id}.current', units: 'A' },
  cellVoltage: { title: 'Cell voltage, per cell (V)', default: 'electrical.batteries.{id}.cellVoltages.{n}.voltage', units: 'V', description: 'Cell voltage' },
  cellBalancing: { title: 'Cell balancing, per cell (1 = balancing)', default: 'electrical.batteries.{id}.cellVoltages.{n}.balancing', description: 'Cell balancing: 1 = balancing, 0 = not' },
  capacityActual: { title: 'Full-charge capacity (J)', default: 'electrical.batteries.{id}.capacity.actual', units: 'J' },
  capacityRemaining: { title: 'Remaining capacity (J)', default: 'electrical.batteries.{id}.capacity.remaining', units: 'J' },
  capacityNominal: { title: 'Design capacity (J)', default: 'electrical.batteries.{id}.capacity.nominal', units: 'J' },
  timeRemaining: { title: 'Time remaining (s)', default: 'electrical.batteries.{id}.capacity.timeRemaining', units: 's' },
  stateOfHealth: { title: 'State of health (ratio)', default: 'electrical.batteries.{id}.capacity.stateOfHealth', units: 'ratio' },
  cycles: { title: 'Charge cycles', default: 'electrical.batteries.{id}.cycles', description: 'Charge cycles counted by the BMS' },
  temperature: { title: 'Battery temperature (K)', default: 'electrical.batteries.{id}.temperature', units: 'K' },
  batteryTemperature: { title: 'Battery temperature, per sensor (K)', default: 'electrical.batteries.{id}.batteryTemperatures.{n}.temperature', units: 'K', description: 'Battery temperature sensor' },
  mosTemperature: { title: 'MOSFET temperature (K)', default: 'electrical.batteries.{id}.mosTemperature', units: 'K', description: 'BMS MOSFET temperature' },
  pcbTemperature: { title: 'BMS board temperature (K)', default: 'electrical.batteries.{id}.pcbTemperature', units: 'K', description: 'BMS board temperature' },
  protectionStatus: { title: 'Protection status (object)', default: 'electrical.batteries.{id}.protectionStatus', description: 'Active BMS protections, faults and warnings' },
  protectionAlarm: { title: 'Protection alarm (notification)', default: 'notifications.electrical.batteries.{id}.protectionStatus' },
  rssi: { title: 'Bluetooth signal strength (dBm)', default: 'electrical.batteries.{id}.bluetooth.rssi', description: 'Bluetooth signal strength of the BMS in dBm, as last seen by the server' },
  reachable: { title: 'BMS reachable (1 = data arriving)', default: 'electrical.batteries.{id}.bluetooth.reachable', description: 'BMS reachable over Bluetooth: 1 = data arriving, 0 = not' }
}

// Path value that turns a single value off.
const PATH_OFF = '-'

// Returns (key, index?) -> path for one device, applying its overrides.
// {batteryID} is accepted as an alias of {id}, so paths copied from
// bt-sensors-plugin-sk work unchanged.
function pathResolver (id, overrides) {
  const templates = {}
  for (const [key, def] of Object.entries(PATHS)) templates[key] = def.default
  if (Array.isArray(overrides)) {
    for (const o of overrides) {
      const path = typeof o?.path === 'string' ? o.path.trim() : ''
      if (PATHS[o?.value] && path !== '') templates[o.value] = path
    }
  }
  return (key, index) => templates[key] === PATH_OFF ? null : templates[key]
    .replace(/\{(id|batteryID)\}/g, id)
    .replace(/\{n\}/g, index === undefined ? '' : String(index + 1))
    .replace(/\{i\}/g, index === undefined ? '' : String(index))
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

  // Per device id: path resolver (see PATHS above) and the last alarm
  // state sent, so the protection notification is only re-sent on change.
  const pathsById = new Map()
  const lastAlarmKey = new Map()
  // Per device id: last published reachable flag and RSSI (sent on change),
  // and the paths whose metadata (units, description) was already offered.
  const lastReachable = new Map()
  const lastRssi = new Map()
  const metaDone = new Set()
  let metaQueue = Promise.resolve()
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
    if (typeof r.pcbTemperatureC === 'number') temps.push(`board: ${r.pcbTemperatureC.toFixed(1)}°C`)
    const tempsText = temps.length > 0 ? `\n      temp: ${temps.join(', ')}` : ''
    const extras = []
    if (typeof r.cycles === 'number') extras.push(`${r.cycles} cycles`)
    if (typeof r.stateOfHealth === 'number') extras.push(`SOH ${r.stateOfHealth}%`)
    if (r.deviceInfo) extras.push(`firmware ${r.deviceInfo.firmwareVersion}`)
    if (typeof r.rssi === 'number') extras.push(`signal ${r.rssi} dBm`)
    const extrasText = extras.length > 0 ? `\n      ${extras.join(', ')}` : ''
    const alarm = protectionAlarm(r)
    const alarmText = alarm && alarm.state !== 'normal' ? `\n      ${alarm.state}: ${alarm.message}` : ''
    return `${statusIcon(r)} ${id} — ${r.soc}% SOC, ${r.packVoltage.toFixed(2)} V, ${r.current.toFixed(2)} A${cells}${tempsText}${extrasText}${alarmText}\n      (last update ${r.at})`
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
          },
          pollInterval: {
            type: 'number',
            title: 'Request interval (s)',
            description: 'How often the plugin asks a Daly or WattCycle BMS for data (1-300 s). JK sends on its own. Only used with the server BLE API (signalk-server >= 2.31).',
            minimum: 1,
            maximum: 300,
            default: 5
          },
          paths: {
            type: 'array',
            title: 'Custom SignalK paths (optional)',
            description: 'Replace the default path of single values, e.g. to keep the paths of the plugin used before, or enter "-" to not publish a value. Placeholders: {id} (or {batteryID}) = instance ID, {n} = cell/sensor number from 1, {i} = from 0. Units stay the SignalK ones. The status page only knows the default paths.',
            items: {
              type: 'object',
              required: ['value', 'path'],
              properties: {
                value: {
                  type: 'string',
                  title: 'Value',
                  enum: Object.keys(PATHS),
                  enumNames: Object.entries(PATHS).map(([, p]) => `${p.title} — default ${p.default}`)
                },
                path: {
                  type: 'string',
                  title: 'Path'
                }
              }
            },
            default: []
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

    pathsById.clear()
    lastAlarmKey.clear()
    lastReachable.clear()
    lastRssi.clear()
    metaDone.clear()
    for (const d of allDevices) pathsById.set(d.id, pathResolver(d.id, d.paths))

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
      onReading: (msg) => publishReading(msg),
      wattcycleHeads: loadWattcycleHeads(),
      onWattcycleHeadConfirmed: saveWattcycleHead
    })
    bleWorker.start()

    const mode = usingBleApi ? 'server BLE API' : 'Python worker (upgrade signalk-server to >=2.31.0 for the built-in BLE API)'
    statusText = `Running (${mode}) — polling ${devices.length} device(s): ${devices.map((d) => d.id).join(', ')}`
    if (disabled.length > 0) statusText += ` (${disabled.length} disabled: ${disabled.map((d) => d.id).join(', ')})`
    app.setPluginStatus(statusText)
  }

  // WattCycle frame head per MAC that answered on an earlier run (see
  // bleApiWorker.js), kept in the plugin's data directory so a restart
  // does not cost a 20 s watchdog round with the wrong head first.
  const WATTCYCLE_HEADS_FILE = 'wattcycle-frame-heads.json'

  function wattcycleHeadsPath () {
    return typeof app.getDataDirPath === 'function' ? path.join(app.getDataDirPath(), WATTCYCLE_HEADS_FILE) : null
  }

  function loadWattcycleHeads () {
    const file = wattcycleHeadsPath()
    if (!file) return {}
    try {
      const heads = JSON.parse(fs.readFileSync(file, 'utf8'))
      return heads && typeof heads === 'object' ? heads : {}
    } catch (err) {
      if (err.code !== 'ENOENT') app.debug(`could not read ${file}: ${err.message}`)
      return {}
    }
  }

  function saveWattcycleHead (mac, head) {
    const file = wattcycleHeadsPath()
    if (!file) return
    const heads = { ...loadWattcycleHeads(), [mac]: head }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(heads, null, 2))
    app.debug(`WattCycle ${mac}: frame head 0x${head.toString(16)} stored`)
  }

  function publishReading (msg) {
    const { id, error } = msg
    const now = Date.now()
    const at = formatTime(now)

    if (error) {
      app.debug(`${id}: ${error}`)
      lastReadings.set(id, { error, at })
      publishReachable(id, false)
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

  // Protection/fault/warning state of a reading as a SignalK notification
  // value, or null if the protocol reports none (JK, Daly). Only a
  // hardware fault (cell, MOSFET, sensor) is an alarm with sound. A
  // tripped protection is often routine - the charge cut-off of a full
  // battery reports "total overcharge" on every full charge - so it is a
  // visual warn; the BMS's own pre-limit warnings are a visual alert.
  function protectionAlarm (msg) {
    if (msg.warningInfoUnavailable) {
      // Unknown is not "normal": a tripped protection may still be active.
      return { state: 'warn', method: ['visual'], message: 'protection status unavailable - the BMS stopped answering warning-info requests' }
    }
    if (!Array.isArray(msg.protections) && !Array.isArray(msg.faults) && !Array.isArray(msg.warnings)) return null
    const protections = msg.protections ?? []
    const faults = msg.faults ?? []
    const warnings = msg.warnings ?? []
    const parts = []
    if (protections.length > 0) parts.push(`protection: ${protections.join(', ')}`)
    if (faults.length > 0) parts.push(`fault: ${faults.join(', ')}`)
    if (warnings.length > 0) parts.push(`warning: ${warnings.join(', ')}`)
    if (faults.length > 0) return { state: 'alarm', method: ['visual', 'sound'], message: parts.join('; ') }
    if (protections.length > 0) return { state: 'warn', method: ['visual'], message: parts.join('; ') }
    if (warnings.length > 0) return { state: 'alert', method: ['visual'], message: parts.join('; ') }
    return { state: 'normal', method: [], message: 'no active protections, faults or warnings' }
  }

  // Offers units and a description for each path once per start, through
  // the server's setDefaultMetadata (signalk-server >= 2.x): it only fills
  // in fields the user has not set, so own zones and units are kept.
  // Custom paths (e.g. cell{i}.voltage) have no schema metadata at all
  // and would otherwise show up without units in clients and loggers.
  function offerMetadata (key, path) {
    if (!path || path.startsWith('notifications.') || metaDone.has(path)) return
    metaDone.add(path)
    if (typeof app.setDefaultMetadata !== 'function') return
    const def = PATHS[key]
    const meta = {}
    if (def.units) meta.units = def.units
    if (def.description) meta.description = def.description
    if (Object.keys(meta).length === 0) return
    // One at a time: every call rewrites the server's baseDeltas.json.
    metaQueue = metaQueue
      .then(() => app.setDefaultMetadata(path, meta))
      .catch((err) => app.debug(`metadata for ${path}: ${err.message}`))
  }

  function sendValues (id, values) {
    const out = values.filter((v) => v.path)
    if (out.length === 0) return
    app.handleMessage(plugin.id, {
      updates: [
        {
          // One source per device (signalk-bms-ble.<id>) instead of the
          // server's default "<label>.XX", so several BMS can be told apart
          // in source priorities, the data browser and loggers.
          source: { label: plugin.id, src: id },
          $source: `${plugin.id}.${id}`,
          values: out
        }
      ]
    })
  }

  function publishReachable (id, reachable) {
    if (lastReachable.get(id) === reachable) return
    lastReachable.set(id, reachable)
    const p = pathsById.get(id) ?? pathResolver(id)
    const path = p('reachable')
    offerMetadata('reachable', path)
    const values = [{ path, value: reachable ? 1 : 0 }]
    // Unreachable: the last signal strength is no longer current.
    if (!reachable && lastRssi.has(id)) {
      lastRssi.delete(id)
      values.push({ path: p('rssi'), value: null })
    }
    sendValues(id, values)
  }

  function publishToSignalK (id, msg) {
    const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v)
    const resolve = pathsById.get(id) ?? pathResolver(id)
    // Remembers which value each path carries, for its metadata.
    const keyOfPath = new Map()
    const p = (key, index) => {
      const path = resolve(key, index)
      if (path) keyOfPath.set(path, key)
      return path
    }
    const values = [
      // SignalK spec puts state of charge under capacity, not as a
      // top-level battery field - signalk-to-nmea2000 (and other
      // spec-conformant consumers) only pick it up from there.
      { path: p('stateOfCharge'), value: msg.soc / 100 },
      { path: p('voltage'), value: msg.packVoltage },
      { path: p('current'), value: msg.current }
    ]

    if (Array.isArray(msg.cellVoltages)) {
      msg.cellVoltages.forEach((v, i) => {
        if (isFiniteNumber(v)) values.push({ path: p('cellVoltage', i), value: v })
      })
    }
    // 1/0 rather than true/false, so loggers that only store numbers
    // (InfluxDB/QuestDB writers) keep it, same as bt-sensors-plugin-sk.
    if (Array.isArray(msg.balancing)) {
      msg.balancing.forEach((b, i) => {
        if (typeof b === 'boolean') values.push({ path: p('cellBalancing', i), value: b ? 1 : 0 })
      })
    }

    // SignalK's electrical.batteries.<id>.temperature is a single Kelvin
    // value ("Temperature measured within or on the device", the
    // dcQualities definition shared across electrical devices - see
    // schemas/groups/electrical.json in SignalK/specification). The BMS's
    // MOSFET/semiconductor and board temperatures have no standard
    // battery-schema path, so they're published under plugin-specific
    // extension paths instead (mosTemperature, pcbTemperature) - generic
    // SignalK clients won't render them, but they're there for anyone
    // consuming this plugin's own paths directly. JK/Daly temperatures
    // are unverified against real hardware (see jk.js's/daly.js's
    // readTempC comments) - added for
    // github.com/matztam/signalk-bms-ble/issues/2, please report back
    // whether the values look right on your device.
    const CELSIUS_TO_KELVIN = 273.15
    if (isFiniteNumber(msg.batteryTemperatureC)) {
      values.push({ path: p('temperature'), value: msg.batteryTemperatureC + CELSIUS_TO_KELVIN })
    }
    if (Array.isArray(msg.batteryTemperaturesC)) {
      msg.batteryTemperaturesC.forEach((t, i) => {
        if (isFiniteNumber(t)) values.push({ path: p('batteryTemperature', i), value: t + CELSIUS_TO_KELVIN })
      })
    }
    if (isFiniteNumber(msg.mosTemperatureC)) {
      values.push({ path: p('mosTemperature'), value: msg.mosTemperatureC + CELSIUS_TO_KELVIN })
    }
    if (isFiniteNumber(msg.pcbTemperatureC)) {
      values.push({ path: p('pcbTemperature'), value: msg.pcbTemperatureC + CELSIUS_TO_KELVIN })
    }

    if (isFiniteNumber(msg.cycles)) values.push({ path: p('cycles'), value: msg.cycles })
    if (isFiniteNumber(msg.stateOfHealth)) values.push({ path: p('stateOfHealth'), value: msg.stateOfHealth / 100 })

    // BMS-reported current full-charge capacity (not a fixed nameplate
    // value - drifts with cell aging/calibration, read live from each
    // device; see ble_worker.py). SignalK's capacity.* are in joules, so
    // convert Ah -> Wh (x packVoltage) -> J (x3600). The live pack voltage
    // is used for all three, so they stay comparable with each other.
    if (isFiniteNumber(msg.designCapacityAh) && isFiniteNumber(msg.packVoltage)) {
      values.push({ path: p('capacityNominal'), value: msg.designCapacityAh * msg.packVoltage * 3600 })
    }
    if (isFiniteNumber(msg.fullChargeCapacityAh) && isFiniteNumber(msg.packVoltage)) {
      const actualJ = msg.fullChargeCapacityAh * msg.packVoltage * 3600
      values.push({ path: p('capacityActual'), value: actualJ })

      // Prefer the BMS's own remaining-capacity counter where the protocol
      // has one (WattCycle): it's what the BMS derives SOC from, at 0.1 Ah
      // resolution, while SOC itself is a whole percent.
      const remainingAh = isFiniteNumber(msg.remainingCapacityAh)
        ? msg.remainingCapacityAh
        : isFiniteNumber(msg.soc) ? (msg.soc / 100) * msg.fullChargeCapacityAh : undefined
      if (isFiniteNumber(remainingAh)) {
        values.push({ path: p('capacityRemaining'), value: remainingAh * msg.packVoltage * 3600 })

        // Only meaningful while discharging (current < 0, per SignalK's
        // sign convention) - charging or idle has no "time until empty".
        const avgCurrent = isFiniteNumber(msg.current) ? smoothCurrent(id, msg.current) : undefined
        if (isFiniteNumber(avgCurrent) && avgCurrent < -MIN_DISCHARGE_CURRENT_A) {
          const timeRemainingS = (remainingAh / -avgCurrent) * 3600
          values.push({ path: p('timeRemaining'), value: timeRemainingS })
        }
      }
    }

    // Warning info expired (WattCycle stopped answering DP 0x8D): null
    // invalidates the last published flags in SignalK, which omitting
    // them would not.
    if (msg.warningInfoUnavailable && Array.isArray(msg.cellVoltages)) {
      msg.cellVoltages.forEach((_, i) => values.push({ path: p('cellBalancing', i), value: null }))
    }

    const alarm = protectionAlarm(msg)
    if (alarm) {
      values.push({
        path: p('protectionStatus'),
        value: msg.warningInfoUnavailable
          ? null
          : { protections: msg.protections ?? [], faults: msg.faults ?? [], warnings: msg.warnings ?? [] }
      })
      // Notifications only on change: re-sending the same state every few
      // seconds would re-trigger alarm sounds in some clients.
      const key = `${alarm.state}|${alarm.message}`
      if (lastAlarmKey.get(id) !== key) {
        lastAlarmKey.set(id, key)
        values.push({ path: p('protectionAlarm'), value: alarm })
      }
    }

    if (isFiniteNumber(msg.rssi) && lastRssi.get(id) !== msg.rssi) {
      lastRssi.set(id, msg.rssi)
      values.push({ path: p('rssi'), value: msg.rssi })
    }

    for (const v of values) {
      const key = keyOfPath.get(v.path)
      if (key) offerMetadata(key, v.path)
    }
    sendValues(id, values)
    publishReachable(id, true)
  }

  plugin.stop = function () {
    if (bleWorker) {
      bleWorker.stop()
      bleWorker = null
    }
    lastReadings.clear()
    smoothedCurrent.clear()
    pathsById.clear()
    lastAlarmKey.clear()
    lastReachable.clear()
    lastRssi.clear()
    metaDone.clear()
    statusText = ''
    app.setPluginStatus('Stopped')
  }

  return plugin
}
