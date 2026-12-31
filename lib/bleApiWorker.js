'use strict'

// Uses SignalK server's own BLE Provider API (app.bleApi, added in
// signalk-server 2.31.0) instead of spawning ble_worker.py. The server
// handles discovery, GATT connection lifecycle, provider selection, and
// reconnection - everything ble_worker.py/BleWorker previously had to
// implement itself (persistent connections, connect_lock serialization,
// the watchdog thread). See index.js for how this is chosen over
// BleWorker (the Python-subprocess fallback for servers older than
// 2.31.0).
//
// Same public interface as BleWorker ({ app, devices, onReading },
// start()/stop()) so index.js can use either without caring which one
// it got.

const jk = require('./protocols/jk')
const daly = require('./protocols/daly')
const wattcycle = require('./protocols/wattcycle')
const { implausibleReadingReason } = require('./protocols/sanity')

// subscribeGATT() rejects immediately with "No provider ... can see <mac>"
// if no provider has observed an advertisement from the device yet - it
// does not itself wait for discovery, unlike bleak's find_device_by_address
// (which the Python fallback relies on and which blocks until found or
// timed out). Observed live: right after a fresh signalk-server boot, the
// very first subscribeGATT() call for every device fails this way because
// the local BlueZ provider's own scan hasn't produced an advertisement yet
// for any of them - not a per-device problem, just the server not having
// "seen" anything yet. Retrying with a short delay lets discovery catch up.
const RETRY_DELAY_MS = 5000

// A device can also disappear from the server's view for a much less
// transient reason: BlueZ itself already holds a stale/orphaned GATT
// connection to it (Connected: yes in `bluetoothctl info`) left over from
// an earlier connection attempt that was never cleanly closed. A connected
// BLE peripheral stops advertising, so the server's device table - which
// only learns about devices from advertisements - loses it entirely, and
// subscribeGATT() then fails with the same "No provider ... can see <mac>"
// error indefinitely, no amount of retrying fixes it. Observed live: this
// resolved itself instantly once the stale connection was closed with
// `bluetoothctl disconnect <mac>` on the server. This plugin has no way to
// force that disconnect itself (there's no BLE API for "release a
// connection you didn't make"), so past this many consecutive failures for
// the same device we stop treating it as ordinary "still searching" and
// call it out distinctly, so it's visible in the plugin's status/log
// instead of silently retrying forever indistinguishably from a device
// that's simply out of range.
const STALE_CONNECTION_HINT_THRESHOLD = 12

// Watchdog for a connection that's gone quiet without ever firing
// onDisconnect. handle.onDisconnect() is the server's job to call, and it
// should cover every real disconnect - but relying on it alone means a
// connection that's silently stopped delivering notifications (BlueZ-level
// hiccup, a GATT subscription that got dropped without the underlying link
// dropping, etc.) would sit there forever looking "connected" while no data
// ever arrives. Both device types notify at least every few seconds
// (Daly's periodicWrite triggers a response roughly every
// daly.REQUEST_INTERVAL_MS; JK pushes continuously), so anything beyond
// this counts as gone even if the server hasn't told us so yet.
const DATA_TIMEOUT_MS = 20000

// Request interval of a polled device (Daly, WattCycle): the device's own
// pollInterval setting in seconds, else the protocol default. JK pushes on
// its own and has none. The data timeout grows with it, so a slow poll
// rate is not mistaken for a silent connection.
const MIN_POLL_INTERVAL_MS = 1000
const MAX_POLL_INTERVAL_MS = 300000
function pollIntervalMs (device, protocolDefaultMs) {
  const s = Number(device.pollInterval)
  if (!Number.isFinite(s) || s <= 0) return protocolDefaultMs
  return Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, Math.round(s * 1000)))
}
function dataTimeoutMs (intervalMs) {
  return intervalMs ? Math.max(DATA_TIMEOUT_MS, 3 * intervalMs + 5000) : DATA_TIMEOUT_MS
}

class BleApiWorker {
  // wattcycleHeads: { MAC: head } remembered from earlier runs, used as
  // the first head to try; onWattcycleHeadConfirmed(mac, head) is called
  // once per run when a head produced a valid frame and differs from the
  // remembered one, so the caller can store it.
  constructor ({ app, devices, onReading, wattcycleHeads = {}, onWattcycleHeadConfirmed = () => {} }) {
    this.app = app
    this.devices = devices
    this.onReading = onReading
    this._handles = new Map() // device id -> GATTSubscriptionHandle
    this._watchdogs = new Map() // device id -> data-timeout setInterval handle
    this._retryTimers = new Set()
    // MAC -> WattCycle frame head (0x7E or 0x1E) to request with, and the
    // MACs whose head has produced a valid frame in this run - the head is
    // a property of the firmware, so a confirmed one is never switched
    // again, however often the connection drops later. A remembered head
    // only decides the first attempt: if it stops answering (e.g. new
    // firmware), the watchdog switch still applies.
    this._wattcycleHeads = new Map()
    for (const [mac, head] of Object.entries(wattcycleHeads || {})) {
      if (head === wattcycle.FRAME_HEAD || head === wattcycle.FRAME_HEAD_ALT) this._wattcycleHeads.set(mac.toUpperCase(), head)
    }
    this._rememberedWattcycleHeads = new Map(this._wattcycleHeads)
    this._wattcycleHeadConfirmed = new Set()
    this._onWattcycleHeadConfirmed = onWattcycleHeadConfirmed
    this._unsubscribeAdvertisements = null
    this._stopping = false
  }

  start () {
    this._stopping = false
    // subscribeGATT() only considers devices the server's own deviceTable
    // already knows about (populated from the advertisement stream), and
    // does not itself listen for advertisements or wait for one to arrive
    // - it fails immediately with "No provider ... can see <mac>" for any
    // device nobody has subscribed to advertisements for yet, even though
    // the device is right there and BlueZ/bluetoothctl sees it fine.
    // Observed live: with no onAdvertisement() subscriber at all, the
    // local BlueZ provider's advertisement handler bails out before ever
    // touching the device table (see LocalBLEProvider.emitDeviceAdvertisement's
    // `if (this.advCallbacks.size === 0) return`), so subscribeGATT()
    // never succeeds no matter how long you retry - discovery is
    // technically running, but its results are discarded. We don't care
    // about the advertisement contents ourselves; this subscription exists
    // purely to keep the device table populated so subscribeGATT() has
    // something to select a provider from.
    this._unsubscribeAdvertisements = this.app.bleApi.onAdvertisement(
      this.app.pluginId || 'signalk-bms-ble',
      () => {}
    )
    for (const device of this.devices) {
      this._subscribe(device)
    }
  }

  async _subscribe (device) {
    const { app, onReading } = this
    const { id, type, address } = device
    const mac = address.toUpperCase()

    // Frame head this connection attempt sends with (WattCycle only) - see
    // the head switch in the watchdog below.
    const wattcycleHead = this._wattcycleHeads.get(mac) ?? wattcycle.FRAME_HEAD

    const intervalMs = type === 'daly'
      ? pollIntervalMs(device, daly.REQUEST_INTERVAL_MS)
      : type === 'wattcycle' ? pollIntervalMs(device, wattcycle.REQUEST_INTERVAL_MS) : null
    const timeoutMs = dataTimeoutMs(intervalMs)

    let descriptor
    if (type === 'jk') {
      descriptor = {
        mac,
        service: jk.SERVICE_UUID,
        notify: [jk.NOTIFY_CHAR],
        // withResponse: false - matches ble_worker.py's write_gatt_char(...,
        // response=False). Confirmed live: the server's default (write
        // *with* response) gets "Write not permitted" back from these
        // devices' write characteristics; only write-without-response
        // succeeds, same as the Python fallback always used.
        init: jk.initWrites.map((data) => ({ uuid: jk.NOTIFY_CHAR, data: data.toString('hex'), withResponse: false }))
      }
    } else if (type === 'daly') {
      descriptor = {
        mac,
        service: daly.SERVICE_UUID,
        notify: [daly.NOTIFY_CHAR],
        periodicWrite: [{
          uuid: daly.WRITE_CHAR,
          data: daly.buildRequest().toString('hex'),
          intervalMs,
          // See the withResponse comment on the JK descriptor above - same
          // "Write not permitted" failure observed live on Daly's write
          // characteristic with the server's default write-with-response.
          withResponse: false
        }]
      }
    } else if (type === 'wattcycle') {
      descriptor = {
        mac,
        service: wattcycle.SERVICE_UUID,
        notify: [wattcycle.NOTIFY_CHAR],
        // No `init`: the server runs init writes *before* enabling
        // notifications (executeGATTLifecycle steps 5 and 6), the opposite
        // of the order wattcycle_ble and bt-sensors use successfully. The
        // auth write is done through handle.write() instead, once
        // subscribeGATT() has resolved (notifications already on) and again
        // after every server-side reconnect - see initWattcycle() below.
        // The first periodic write only fires after intervalMs, so auth
        // and the product-info request always go out first.
        periodicWrite: [{
          uuid: wattcycle.WRITE_CHAR,
          data: wattcycle.buildRequest(wattcycle.DP_ANALOG_QUANTITY, wattcycleHead).toString('hex'),
          intervalMs,
          withResponse: false
        }]
      }
    } else {
      app.debug(`BLE API worker: unknown device type "${type}" for ${id}, skipping`)
      return
    }

    // A fresh assembler per (re)connection: jk.JkFrameAssembler/
    // wattcycle.WattcycleFrameAssembler buffer partial frames across
    // notifications, and a stale partial frame from before a disconnect
    // should never be stitched onto bytes from the new connection.
    let jkAssembler = type === 'jk' ? new jk.JkFrameAssembler() : null

    // WattCycle per-connection state, same lifetime as the assembler:
    // whether any CRC-valid frame arrived (drives the frame-head switch),
    // the latest warning info (merged into the next analog reading) and
    // the product info answered once per connection.
    const newWattcycleState = () => ({
      assembler: new wattcycle.WattcycleFrameAssembler(),
      validFrameSeen: false,
      warning: null,
      warningAt: 0,
      // When this connection first asked for warning info: if no answer
      // ever comes, the protection state counts as unavailable once the
      // same expiry has passed, instead of leaving the values published
      // before the reconnect standing.
      firstWarningRequestAt: null,
      product: null
    })
    let wc = type === 'wattcycle' ? newWattcycleState() : null
    // The live handle, for the follow-up requests WattCycle sends from the
    // notification callback (subscribeGATT() only hands it out once the
    // first connection is up).
    let currentHandle = null
    // Bumped on every connect/disconnect: the server reuses the same
    // handle across its own reconnects, so an auth sequence still waiting
    // from an earlier connection is recognised by this, not by the handle.
    let connectionGen = 0

    // Reset on every construction and every successful (re)connection - see
    // the DATA_TIMEOUT_MS comment above.
    let lastDataAt = Date.now()

    // Signal strength as the server's device table last saw it (it keeps
    // updating a connected device's entry). Fetched in the background and
    // attached to the next reading, so a slow lookup never delays data.
    let rssi
    const refreshRssi = () => {
      if (typeof app.bleApi.getDevice !== 'function') return
      Promise.resolve(app.bleApi.getDevice(mac)).then((entry) => {
        // 0 is the server's placeholder for "claimed, never advertised".
        rssi = Number.isFinite(entry?.rssi) && entry.rssi < 0 ? entry.rssi : undefined
      }, () => {})
    }

    const deliver = (reading) => {
      if (rssi !== undefined) reading = { ...reading, rssi }
      refreshRssi()
      const reason = implausibleReadingReason(reading)
      if (reason != null) {
        // Don't let the server's reconnect/failover logic loop on this -
        // a wrong offset is a static property of this device/firmware,
        // not a transient BLE hiccup, so retrying just repeats the same
        // misparse. Report once per reading instead so the cause (not
        // just "no data") is visible in the plugin's SignalK status and
        // this device's readings never reach SignalK.
        app.debug(`BLE API worker: ${id}: implausible reading, dropped (${reason})`)
        onReading({
          id,
          error: `implausible reading (${reason}) - this BMS's firmware/` +
            'hardware generation may need a different field offset; ' +
            'see diag/findings/PROTOCOL_NOTES.md and please open an issue ' +
            'with your device model'
        })
        return
      }
      onReading({ id, ...reading })
    }

    const wattcycleWrite = (dp, label) => {
      const handle = currentHandle
      if (!handle) return
      handle.write(wattcycle.WRITE_CHAR, wattcycle.buildRequest(dp, wattcycleHead), false).catch((err) => {
        app.debug(`BLE API worker: ${id} (${mac}): ${label} request failed — ${err.message}`)
      })
    }

    const handleWattcycleFrames = (frames) => {
      for (const frame of frames) {
        wc.validFrameSeen = true
        if (!this._wattcycleHeadConfirmed.has(mac)) {
          this._wattcycleHeadConfirmed.add(mac)
          if (this._rememberedWattcycleHeads.get(mac) !== wattcycleHead) {
            this._rememberedWattcycleHeads.set(mac, wattcycleHead)
            try {
              this._onWattcycleHeadConfirmed(mac, wattcycleHead)
            } catch (err) {
              app.debug(`BLE API worker: ${id}: storing frame head failed — ${err.message}`)
            }
          }
        }
        if (frame.error) {
          app.debug(`BLE API worker: ${id}: device answered DP 0x${frame.dp.toString(16)} with an error`)
        } else if (frame.product) {
          wc.product = frame.product
          app.debug(`BLE API worker: ${id}: firmware ${frame.product.firmwareVersion}, serial ${frame.product.serialNumber}`)
        } else if (frame.warning) {
          wc.warning = frame.warning
          wc.warningAt = Date.now()
        } else if (frame.analog) {
          const reading = { ...frame.analog }
          // Warning info is requested right after each analog answer, so it
          // describes the previous cycle; drop it once it's clearly stale
          // (the device stopped answering 0x8D) rather than keep showing an
          // old alarm state forever.
          const now = Date.now()
          const neverAnswered = !wc.warning && wc.firstWarningRequestAt !== null && now - wc.firstWarningRequestAt > 3 * intervalMs
          if (wc.warning && now - wc.warningAt <= 3 * intervalMs) {
            Object.assign(reading, wc.warning)
          } else if (wc.warning || neverAnswered) {
            // Tell the publisher, so it invalidates the protection and
            // balancing values instead of leaving the last ones standing.
            reading.warningInfoUnavailable = true
          }
          if (wc.product) reading.deviceInfo = wc.product
          deliver(reading)
          // Strictly one request at a time: 0x8D only after the 0x8C
          // answer is complete, so two responses never interleave.
          if (wc.firstWarningRequestAt === null) wc.firstWarningRequestAt = now
          wattcycleWrite(wattcycle.DP_WARNING_INFO, 'warning-info')
        }
      }
    }

    const handleNotification = (charUuid, data) => {
      if (type === 'wattcycle') {
        // Only CRC-valid frames count as data: a unit on the wrong frame
        // head that still sends other bytes must not hold off the watchdog
        // and with it the head switch. A complete answer arrives every
        // interval, far inside the timeout, so fragments are not at risk.
        const frames = wc.assembler.feed(data)
        if (frames.length > 0) lastDataAt = Date.now()
        handleWattcycleFrames(frames)
        return
      }
      lastDataAt = Date.now()
      const reading = type === 'jk' ? jkAssembler.feed(data) : daly.parseNotification(data)
      if (reading != null) deliver(reading)
    }

    // Auth, then product info - with notifications already enabled, the
    // order wattcycle_ble and bt-sensors use. bt-sensors writes the key as
    // an acknowledged write and that works on real units; the
    // unacknowledged form is tried as a fallback in case a firmware only
    // accepts that. wattcycle_ble waits 0.5s after auth before its first
    // read.
    const initWattcycle = async (handle) => {
      const gen = connectionGen
      try {
        await handle.write(wattcycle.AUTH_CHAR, wattcycle.AUTH_KEY, true)
      } catch (err) {
        app.debug(`BLE API worker: ${id} (${mac}): auth write with response failed (${err.message}), retrying without`)
        try {
          await handle.write(wattcycle.AUTH_CHAR, wattcycle.AUTH_KEY, false)
        } catch (err2) {
          app.debug(`BLE API worker: ${id} (${mac}): auth write failed — ${err2.message}`)
        }
      }
      await this._wait(500)
      if (this._stopping || currentHandle !== handle || gen !== connectionGen) return
      wattcycleWrite(wattcycle.DP_PRODUCT_INFO, 'product-info')
    }

    // subscribeGATT() covers reconnection once it has succeeded once (the
    // server re-executes the descriptor's connect->discover->subscribe
    // lifecycle on disconnect - see handle.onDisconnect below), but not
    // the initial "device not seen by any provider yet" case - see the
    // RETRY_DELAY_MS comment above. Retry that specific failure
    // indefinitely at a fixed interval; a device that's simply out of
    // range or powered off should keep being retried the same way the
    // Python fallback's run_device() loop did.
    let consecutiveNotSeenFailures = 0
    while (!this._stopping) {
      try {
        const handle = await app.bleApi.subscribeGATT(descriptor, app.pluginId || 'signalk-bms-ble', handleNotification)
        if (this._stopping) {
          await handle.close()
          return
        }
        consecutiveNotSeenFailures = 0
        lastDataAt = Date.now()
        this._handles.set(id, handle)
        currentHandle = handle
        if (type === 'wattcycle') initWattcycle(handle)

        let watchdogFired = false
        const watchdog = setInterval(() => {
          // Guards against firing twice: setInterval's own callback can
          // still be queued/mid-flight for this tick when the clearInterval
          // below runs (e.g. a fake-timer's tick() draining multiple due
          // callbacks before yielding back), so watchdogFired itself - not
          // just clearInterval() - has to gate the body.
          if (watchdogFired) return
          if (Date.now() - lastDataAt < timeoutMs) return
          watchdogFired = true
          clearInterval(watchdog)
          this._watchdogs.delete(id)
          app.debug(`BLE API worker: ${id} (${mac}): no data for ${timeoutMs}ms, forcing reconnect`)
          onReading({ id, error: `no data for ${timeoutMs}ms, reconnecting` })
          if (type === 'jk') jkAssembler = new jk.JkFrameAssembler()
          if (type === 'wattcycle') {
            // A device that has never produced a single CRC-valid frame
            // most likely uses the other frame head - it ignores requests
            // with the wrong one. Switch for the next attempt; a head that
            // has answered once is kept.
            if (!wc.validFrameSeen && !this._wattcycleHeadConfirmed.has(mac)) {
              const next = wattcycleHead === wattcycle.FRAME_HEAD ? wattcycle.FRAME_HEAD_ALT : wattcycle.FRAME_HEAD
              this._wattcycleHeads.set(mac, next)
              app.debug(`BLE API worker: ${id} (${mac}): no valid frame with head 0x${wattcycleHead.toString(16)}, trying 0x${next.toString(16)}`)
            }
            wc = newWattcycleState()
          }
          currentHandle = null
          // handle.close() here does NOT invoke onDisconnect below - the
          // server's closeSession() removes its own disconnect listener
          // before calling device.disconnect(), specifically so a
          // programmatic close() doesn't also fire the "the device went
          // away" callback (see LocalBLEProvider.closeSession). So unlike a
          // real disconnect, this path has to kick off reconnection itself
          // rather than relying on the onDisconnect handler to do it.
          if (this._handles.get(id) === handle) this._handles.delete(id)
          handle.close().catch(() => {})
          if (!this._stopping) this._subscribe(device)
        }, Math.min(timeoutMs, 5000))
        watchdog.unref?.()
        this._watchdogs.set(id, watchdog)

        handle.onDisconnect(() => {
          if (watchdogFired) return
          app.debug(`BLE API worker: ${id} (${mac}): disconnected`)
          onReading({ id, error: 'disconnected' })
          clearInterval(watchdog)
          this._watchdogs.delete(id)
          // A fresh assembler for the next connection - see comment above.
          if (type === 'jk') jkAssembler = new jk.JkFrameAssembler()
          if (type === 'wattcycle') wc = newWattcycleState()
          connectionGen++
        })
        handle.onConnect(() => {
          app.debug(`BLE API worker: ${id} (${mac}): connected`)
          lastDataAt = Date.now()
          // The server re-ran the descriptor lifecycle (notifications on,
          // periodic writes armed) but auth is ours to repeat.
          connectionGen++
          if (type === 'wattcycle') {
            wc = newWattcycleState()
            initWattcycle(handle)
          }
        })
        return
      } catch (err) {
        const isNotSeen = /No provider .* can see/.test(err.message)
        if (isNotSeen) {
          consecutiveNotSeenFailures++
        } else {
          consecutiveNotSeenFailures = 0
        }
        let message = err.message
        if (isNotSeen && consecutiveNotSeenFailures === STALE_CONNECTION_HINT_THRESHOLD) {
          // See the STALE_CONNECTION_HINT_THRESHOLD comment above - this
          // isn't "still searching" anymore, it's had a full minute of the
          // server never seeing an advertisement from a device that's
          // otherwise fine. Surface the likely cause and the manual fix,
          // since this plugin can't force BlueZ to drop the connection
          // itself.
          message = `${err.message} (device not seen for over a minute - ` +
            'this can mean BlueZ already holds a stale connection to it ' +
            'from an earlier attempt that was never closed; try ' +
            `"bluetoothctl disconnect ${mac}" on the server)`
        }
        app.debug(`BLE API worker: ${id} (${mac}): subscribeGATT failed — ${err.message}, retrying in ${RETRY_DELAY_MS}ms`)
        onReading({ id, error: message })
        await this._wait(RETRY_DELAY_MS)
      }
    }
  }

  // Cancellable delay: stop() resolves every pending wait immediately
  // instead of waiting out the current retry backoff, so a device stuck
  // retrying doesn't keep the process/test runner alive after stop() and
  // so _subscribe()'s while loop gets straight back to its
  // !this._stopping check.
  _wait (ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._retryTimers.delete(entry)
        resolve()
      }, ms)
      const entry = { clear: () => { clearTimeout(timer); resolve() } }
      this._retryTimers.add(entry)
    })
  }

  async stop () {
    this._stopping = true
    if (this._unsubscribeAdvertisements) {
      this._unsubscribeAdvertisements()
      this._unsubscribeAdvertisements = null
    }
    for (const entry of this._retryTimers) entry.clear()
    this._retryTimers.clear()
    for (const watchdog of this._watchdogs.values()) clearInterval(watchdog)
    this._watchdogs.clear()
    const closes = [...this._handles.values()].map((handle) => handle.close().catch(() => {}))
    this._handles.clear()
    await Promise.all(closes)
  }
}

module.exports = BleApiWorker
