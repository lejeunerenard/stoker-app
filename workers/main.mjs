// Bare worker: hosts pear-runtime (OTA updates) and the stoker backend.
// Ported from `src/backend/index.mjs` (the old "pearend"). Node-only APIs
// are routed through the package.json#imports map (bare-fs, bare-http1,
// bare-path, bare-events, bare-assert).
import FramedStream from 'framed-stream'
import path from 'path'
import PearRuntime from 'pear-runtime'
import Hyperswarm from 'hyperswarm'
import Corestore from 'corestore'
import goodbye from 'graceful-goodbye'
import storage from 'bare-storage'
import StokerServer from './stoker-server.js'
import { Store, toHex } from './store/index.mjs'
import { LidDetect } from './lid-detect.mjs'
import { applyBlowerModes } from './blower-mode.mjs'
import { LID_OPEN_STATE_PREFIX, lidOpenSensorFromKey, lidAirConfigKey, lidSensorFromAirKey, LID_AIR_CONFIG_PREFIX, LID_MODE_CONFIG_KEY, LID_REF_CONFIG_KEY, BLOWER_MODE_CONFIG_PREFIX, blowerModeConfigKey, blowerModeFromKey } from '../field-names.mjs'
import HRPC from '../spec/hrpc/index.js'

console.log('Starting worker')

const STOKER_IP = '192.168.1.31'

// Positional argv from PearRuntime.run (see electron/main.js):
// [updates, version, upgrade, appName+extension, storageDir, appPath].
// In Bare argv[0]/argv[1] are the executable and worker entry point.
const argv = (i) => Bare.argv[i + 2]

const updaterConfig = {
  updates: argv(0) !== 'false',
  version: argv(1),
  upgrade: argv(2),
  name: argv(3),
  dir: argv(4) || storage.persistent(),
  app: argv(5)
}

const pipe = new FramedStream(Bare.IPC)

const corestore = new Corestore(path.join(updaterConfig.dir, 'pear-runtime', 'corestore'))
const swarm = new Hyperswarm()
const runtime = new PearRuntime({ ...updaterConfig, swarm, store: corestore })

runtime.updater.on('error', (err) => pipe.write('updater-error ' + err.message))

if (updaterConfig.updates !== false) {
  swarm.on('connection', (connection) => corestore.replicate(connection))
  swarm.join(runtime.updater.drive.core.discoveryKey, {
    client: true,
    server: false
  })
}

const rpc = new HRPC(pipe)

// Forward OTA events to the renderer over HRPC (`worker-event` op)
runtime.updater.on('updating', () => rpc.workerEvent({ name: 'updating' }))
runtime.updater.on('updated', () => rpc.workerEvent({ name: 'updated' }))
runtime.updater.on('update-scheduled', () => rpc.workerEvent({ name: 'update-scheduled' }))

rpc.onApplyUpdate(async () => {
  try {
    await runtime.ready()
    await runtime.updater.applyUpdate()
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err.message }
  }
})

const stokerServer = new StokerServer()
const store = new Store({
  path: path.join(updaterConfig.dir, 'stoker-ii')
})

const lidDetect = new LidDetect()

// the switches reach a running worker too, not just the boot read: the form
// re-submit writes the row and the watcher applies it without a restart
let lidMode = null

store.onDidChange(LID_MODE_CONFIG_KEY, (value) => {
  lidMode = value
  lidDetect.setMode(value)
})

const lidAirWatched = new Set()

// a role switch exists for every probe the grill reports, not just the ones
// inference already calls air: the override is exactly what promotes a food
// probe to the signal, and its watcher has to exist before the row is written
function watchLidAir (data) {
  for (const sensor of data.stoker.sensors || []) {
    const key = lidAirConfigKey(sensor.name)
    if (lidAirWatched.has(key)) continue

    lidAirWatched.add(key)
    store.onDidChange(key, (value) => lidDetect.setRole(sensor.name, value))
  }
}

const blowerModes = new Map()
const blowerModeWatched = new Set()

function watchBlowerMode (data) {
  for (const blower of data.stoker.blowers || []) {
    const key = blowerModeConfigKey(blower.id)
    if (blowerModeWatched.has(key)) continue

    blowerModeWatched.add(key)
    store.onDidChange(key, (value) => blowerModes.set(blower.id, value))
  }
}

// Register handlers synchronously: the renderer is already connected over the
// bridge and can send (e.g. `store:get`) before any await resumes this module
rpc.onStoreGet(async ({ key }) => {
  return { value: await store.get(key) }
})

rpc.onStoreSet(async ({ key, value }) => {
  // lid switches ride setIfChanged: a Save Settings that submits the current
  // option back over the persisted row should not rewrite it and ping every
  // watcher, once per sensor per submit, forever
  if (key === LID_MODE_CONFIG_KEY || key.indexOf(LID_AIR_CONFIG_PREFIX) === 0 || key.indexOf(BLOWER_MODE_CONFIG_PREFIX) === 0) {
    await store.setIfChanged(key, value)

    return { success: true }
  }

  const success = await store.set(key, value)
  return { success }
})

rpc.onGetSessions(async () => {
  const sessions = await store.getSessions()

  return { sessions }
})

rpc.onCreateSession((fields) => {
  return store.createSession(fields)
})

rpc.onEditSession(({ sessionId, name }) => {
  return store.updateSession(sessionId, name)
})

rpc.onDeleteSession(async ({ sessionId }) => {
  return { success: await store.deleteSession(sessionId) }
})

// per-poll/per-fetch chatter
const DEBUG = false
// what the detector decided, announced once per change rather than per poll:
// the lid flip rides the stoker error channel tagged `lid`, a slot the
// renderer holds alone — a new open replaces the older line and a close
// clears it — while the missing gate stays a plain error line deduped by
// message identity
let lidOpenAnnounced = false
let lidRefAnnounced = false

function lidClock (at) {
  const date = new Date(at)
  const parts = [date.getHours(), date.getMinutes(), date.getSeconds()]

  return parts.map((number, position) => {
    if (position === 0 || number >= 10) return `${number}`

    return `0${number}`
  }).join(':')
}

function announceLid (lid, stamp) {
  if (lid.open === 1) {
    if (!lidOpenAnnounced) {
      lidOpenAnnounced = true

      let armedAt = Number(stamp)
      for (const probe of lid.perProbe) {
        if (probe.armed === 1 && probe.armedAt !== null) {
          armedAt = probe.armedAt
          break
        }
      }

      stokerServer.emit('stoker:error', {
        lid: `Lid open since ${lidClock(armedAt)}`
      })
    }
  } else if (lid.open === 0) {
    if (lidOpenAnnounced) {
      stokerServer.emit('stoker:error', {
        lid: null
      })
    }

    lidOpenAnnounced = false
  }

  if (lid.noReference && lidMode !== 'off') {
    if (!lidRefAnnounced) {
      lidRefAnnounced = true
      stokerServer.emit('stoker:error', {
        message: 'Lid detection needs a food probe or an override'
      })
    }
  } else if (!lid.noReference) {
    lidRefAnnounced = false
  }
}

const logDebug = DEBUG ? (line) => console.log(line) : () => {}

// The single writer into the timeseries-db overlay: one record per stoker
// poll (measurement 'stoker', session tag, field sensor name); the renderer
// reads it back through `session-data`. The session's target for each sensor is
// seeded from the device's reported `ta` before the poll is recorded, and the
// stoker's own name for each blower is kept as a config row
stokerServer.on('data', async (data) => {
  try {
    await store.seedTargets(data)
    watchLidAir(data)
    watchBlowerMode(data)
    const stamp = new Date()
    const lid = lidDetect.observe(data, stamp)

    announceLid(lid, stamp)

    const recorded = await store.recordStoker(data, stamp, lid.open)
    await store.persistLidState(lid.perProbe, lid.open, Number(stamp))

    const steered = await applyBlowerModes(store, stokerServer.stoker, blowerModes, data)
    for (const steer of steered.applied) logDebug(`steered ${steer.name} to ${steer.sentinel}`)
    for (const refusal of steered.refused) logDebug(`the stoker refused to steer ${refusal.name} to ${refusal.sentinel}`)
    logDebug(`recorded ${recorded.length} datapoints`)

    const { written, failed } = await store.recordBlowerNames(data.stoker.blowers)
    for (const blowerId of written) {
      logDebug(`recorded the stoker's name of ${blowerId}`)
    }
    for (const failure of failed) {
      // the stats row labels that blower by its id until this row lands, so the
      // renderer has to be told
      console.log('blower name error', failure.message)
      rpc.stokerError({ message: failure.message })
    }
  } catch (err) {
    console.log('record error', err)
  }
})

// The worker polls the timeseries-db on this period; the renderer follows one
// live `session-data` stream instead of scheduling its own fetches
const POLL_PERIOD_MS = 5 * 1000

// how far the cursor is rewound on follow-up queries. A series row is created
// by the same flush as a field's first datapoint, so a query whose `findSeries`
// scan ran before that flush cannot see the new field at all; re-querying a
// window covers it, `seen` dedupes the overlap
const CHART_BACKFILL_MS = 60 * 1000

function sleep (ms) {
  return new Promise((cb) => setTimeout(cb, ms))
}

// `session-data` is one live stream per session: it stays open until the
// renderer closes it (`stream.destroy()` sends the bare-rpc DESTROY frame,
// which destroys this side and marks the stream destroyed — the loop check
// below is what stops the polling). Polling the db is this handler's job: the
// renderer just reads chunks as they arrive and re-opens the stream with a
// `since` cursor when it comes back to the chart view
rpc.onSessionData(async (stream) => {
  // `stream.data` is handed over before the request decodes: a synchronous
  // throw here would be an unhandled rejection that ends the worker
  const request = stream.data
  if (!request || !request.sessionId || !request.sessionId.key) {
    logDebug('session-data request without a sessionId')
    stream.end()
    return
  }

  const { sessionId, since } = request

  // an unparsable cursor would silently blank the chart
  if (since && Number(since) !== Number(since)) {
    logDebug('session-data since is not a valid date')
    stream.end()
    return
  }

  logDebug(`session-data for ${toHex(sessionId.key)} since ${since}`)

  // newest timestamp delivered; each query rewinds it by CHART_BACKFILL_MS, so
  // `seen` is kept to that window and holds every name+timestamp a future
  // query can re-request. It is kept as a number: the query bound below has
  // to be a Date, the hyperdb timestamp columns are compact-encoded as dates
  let cursor = since ? Number(since) : null
  const seen = new Map()

  while (!stream.destroyed) {
    const lower = cursor === null
      ? null
      : new Date(Math.max(0, cursor - CHART_BACKFILL_MS))
    let points

    try {
      points = await store.getSessionDatapoints(sessionId, lower)
    } catch (err) {
      // the query failed, the stream did not: stay put and retry next period,
      // so one bad scan does not end the live feed
      console.log('session data query error', err)
      await sleep(POLL_PERIOD_MS)
      continue
    }

    const fresh = []
    for (const point of points) {
      const timestamp = Number(point.timestamp)
      let names = seen.get(timestamp)
      if (!names) {
        names = new Set()
        seen.set(timestamp, names)
      }
      if (names.has(point.name)) continue
      names.add(point.name)
      fresh.push(point)
      if (cursor === null || timestamp > cursor) cursor = timestamp
    }

    if (cursor !== null) {
      const floor = Number(cursor) - CHART_BACKFILL_MS
      for (const timestamp of seen.keys()) {
        if (timestamp < floor) seen.delete(timestamp)
      }
    }

    try {
      const batchSize = 100
      for (let i = 0; i < fresh.length; i += batchSize) {
        stream.write({ sensors: fresh.slice(i, i + batchSize) })
      }
    } catch (err) {
      // streamx drops writes to a closed stream, so the loop check above is
      // what normally ends this: the catch covers a stream that errors out
      console.log('session data write error', err)
      break
    }

    await sleep(POLL_PERIOD_MS)
  }

  stream.end()
})

// `export-session` is a plain request/response: the whole session is read
// and its JSONL lines replied in one response. 
rpc.onExportSession(async ({ sessionId }) => {
  if (!sessionId || !sessionId.key) throw new Error('export-session request without a sessionId')

  logDebug(`export-session for ${toHex(sessionId.key)}`)

  const lines = []
  for await (const line of store.exportSession(sessionId)) lines.push(line)

  return { lines }
})

// the stoker starts polling on boot ensure there is a session to attribute it to
try {
  const bootSessions = await store.getSessions()

  if (!bootSessions.length) {
    const starter = await store.createSession({
      name: `Starter ${new Date().toISOString().slice(0, 10)}`
    })
    await store.set('currentSession', toHex(starter.id.key))
  } else {
    let latest = bootSessions[0]
    for (const session of bootSessions) {
      if (session.id.createdOn > latest.id.createdOn) latest = session
    }

    const latestKey = toHex(latest.id.key)
    if (await store.get('currentSession') !== latestKey) {
      await store.set('currentSession', latestKey)
    }
  }
} catch (err) {
  console.log('boot session setup error', err)
}

// top-level await here would be an uncaught rejection at boot
let stokerIP = null
try {
  stokerIP = await store.get('stokerIP')
} catch (err) {
  console.log('boot config read error', err)
}
// Lid detection reads its switches and persisted event rows at boot: a box
// found open on a previous boot resumes its event instead of waiting to plunge
// again, and its rows carry the arm instant the persisted series proves
async function initLid () {
  lidMode = await store.get(LID_MODE_CONFIG_KEY)
  lidDetect.setMode(lidMode)
  lidDetect.setReference(await store.get(LID_REF_CONFIG_KEY))

  for (const row of await store.configRows(LID_AIR_CONFIG_PREFIX)) {
    lidDetect.setRole(lidSensorFromAirKey(row.key), row.value)
  }

  for (const row of await store.configRows(LID_OPEN_STATE_PREFIX)) {
    if (row.value === null) continue

    lidDetect.seed(lidOpenSensorFromKey(row.key), row.value)
  }
}

try {
  await initLid()
} catch (err) {
  console.log('lid boot setup error', err)
}

async function initBlowerModes () {
  for (const row of await store.configRows(BLOWER_MODE_CONFIG_PREFIX)) {
    // if (row.value === null) continue

    blowerModes.set(blowerModeFromKey(row.key), row.value)
  }
}

try {
  await initBlowerModes()
} catch (err) {
  console.log('blower mode boot setup error', err)
}

if (stokerIP) {
  stokerServer.emit('stoker:setip', stokerIP)
} else {
  stokerServer.emit('stoker:setip', STOKER_IP)
  store.set('stokerIP', STOKER_IP).catch((err) => console.log('store set error', err))
}
// on a first-ever boot the `stokerIP` write above lands after this watcher
// registers, so a fresh install re-emits `stoker:setip` once more: harmless
// here because that boot has no lid rows to clear and empty tracks to reset
store.onDidChange('stokerIP', (newIP, oldIP) => {
  if (newIP !== oldIP) {
    stokerServer.emit('stoker:setip', newIP)
  }
})
stokerServer.on('stoker:setip', async (ip) => {
  // a new IP is a new device: its in-flight event is gone with it, both the
  // tracks held in memory and the rows a restart would otherwise seed back
  lidDetect.reset()
  lidOpenAnnounced = false
  lidRefAnnounced = false
  try {
    for (const row of await store.configRows(LID_OPEN_STATE_PREFIX)) {
      if (row.value === null) continue

      await store.set(row.key, null)
    }

    await store.clearSentinels()

    await store.set('stokerIP', ip)
  } catch (err) {
    console.log('stoker:setip error', err)
  }
})

stokerServer.on('stoker:not-found', () => rpc.stokerNotFound())
stokerServer.on('stoker:error', (error) => rpc.stokerError(error))

stokerServer.on('error', (e) => {
  console.log('error', e)
})

async function teardown () {
  stokerServer.close()
  await pipe.destroy()
}
pipe.on('close', teardown)
pipe.on('end', teardown)

goodbye(async () => {
  await swarm.destroy()
  await runtime.close()
  await corestore.close()
})

console.log('Worker started')
rpc.workerStarted()
