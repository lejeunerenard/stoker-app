import { isSensorField, isBlowerField, blowerFieldId, targetConfigKey, controlConfigKey, lidAssistConfigKey, lidProbeConfigKey, blowerNameConfigKey, TARGET_FIELD_PREFIX, CONTROL_FIELD_PREFIX, LID_ASSIST_FIELD_PREFIX, LID_PROBE_FIELD_PREFIX, CONTROL_MODES, LID_ASSIST_MODES } from '../../field-names.mjs'
import { stokerAddress } from '../../stoker-address.js'
const { toHex } = require('b4a')

export function stokerStore (state, emitter) {
  // Blank state
  state = Object.assign(state, {
    // latest datapoint per field (name → `{ name, tempCurrent, timestamp }`),
    // read by the `latest-stats` view
    latest: {},
    lastUpdate: null,
    stokerIP: null,
    errors: [],
    sessions: [],
    sessionID: null,
    // current session key's hex: the prefix target + control modes are stored
    // under, and the tag the worker records this session's datapoints with
    sessionHex: null,
    // sensor name → app target: the app owns the target, the stoker's reported
    // `ta` is its control channel, not the cook's target
    targets: {},
    // sensor name → `auto` | `on` | `off`, `auto` leaves the stoker's own
    // targeting alone and is what writes nothing to the device
    control: {},
    // blower id → `off` | `assist`: holding a blower off on a lid heuristic
    // means writing to the device, so it is opt-in per session and per blower
    assist: {},
    // blower id -> the food probe its assist compares the box's fall against,
    // named by the settings form: the probe usually reports no blower at all,
    // naming it is all the configuration it needs
    lidProbe: {},
    // blower id → the name the stoker calls it: the ids cross the chart and the
    // stats rows, the names only cross when the worker recorded this row
    blowerNames: {},
    // closer for the live `session-data` stream, null when the chart view is
    // off this route
    chartStream: null,
    // newest timestamp received; a reopened stream's `since` cursor, null =
    // read the whole session
    chartCursor: null,
    // timestamp → field names already delivered at it, kept to the backfill
    // window so the re-requested overlap dedupes in bounded memory
    chartSeen: null,
    // sensor names whose target + control mode have already been asked for this
    // session
    configAsked: new Set(),
    // chart route rendering? `chart:enable`/`chart:disable` from the views set
    // it: the stream only stays open while it is true
    chartView: false
  })

  state.events.SESSION_SET = 'session:set'

  // the worker rewinds its cursor by this much on every query once it has
  // delivered a datapoint (see workers/main.mjs)
  const CHART_BACKFILL_MS = 60000

  emitter.once('store:get:stokerIP', (ip) => {
    if (ip) {
      state.stokerIP = ip
      emitter.emit(state.events.RENDER)
    }
  })

  // every piece of state that belongs to one session: switching sessions or
  // deleting the last one must not carry any of it over, including the live
  // stream the previous session was being streamed for
  function clearSessionState () {
    if (state.chartStream) {
      state.chartStream()
      state.chartStream = null
    }

    state.sessionID = null
    state.sessionHex = null
    state.latest = {}
    state.lastUpdate = null
    state.targets = {}
    state.control = {}
    state.assist = {}
    state.lidProbe = {}
    state.configAsked = new Set()
    state.chartCursor = null
    state.chartSeen = new Map()

    // the form values were typed against the session being left, they are not
    // this session's until the poll streams them back
    emitter.emit(state.events.FORMSTATE_CLEAR_DYNAMIC)
  }

  // errors are shown together: a form submit replaces them (below), but a stoker
  // event only adds to what the user is already being told, and the same message
  // arriving every poll is said once
  const addError = (message) => {
    if (state.errors.indexOf(message) === -1) state.errors.push(message)
  }

  // a sensor's target + control mode are only read the first time the session
  // sees that sensor, the poll that carried it is what names it
  function readSensorConfig (sensorName) {
    if (state.sessionHex === null) return

    state.configAsked.add(sensorName)

    const sessionHex = state.sessionHex
    const targetKey = targetConfigKey(sessionHex, sensorName)
    emitter.once('store:get:' + targetKey, (value) => {
      if (state.sessionHex !== sessionHex) return
      state.targets[sensorName] = value
    })
    emitter.emit('store:get', targetKey)

    const controlKey = controlConfigKey(sessionHex, sensorName)
    emitter.once('store:get:' + controlKey, (value) => {
      if (state.sessionHex !== sessionHex) return
      state.control[sensorName] = value === null ? 'auto' : value
      emitter.emit(state.events.RENDER)
    })
    emitter.emit('store:get', controlKey)
  }

  // the lid switch belongs to a blower: a blower runs if ANY probe assigned to it
  // reads under its target, so the hold is one switch for all of them, and the
  // food probe it compares the fall against is a blower fact read alongside it
  function readBlowerAssist (blowerId) {
    if (state.sessionHex === null) return

    state.configAsked.add(`blower:${blowerId}`)

    const sessionHex = state.sessionHex
    const assistKey = lidAssistConfigKey(sessionHex, blowerId)
    emitter.once('store:get:' + assistKey, (value) => {
      if (state.sessionHex !== sessionHex) return
      state.assist[blowerId] = value === null ? 'off' : value
      emitter.emit(state.events.RENDER)
    })
    emitter.emit('store:get', assistKey)

    // the reference row names a probe seen by the session, usually one with no
    // blower of its own: reading it back is a probe name, nothing else about
    // that probe is asked for here, it owns no target or control of its own
    const probeKey = lidProbeConfigKey(sessionHex, blowerId)
    emitter.once('store:get:' + probeKey, (value) => {
      if (state.sessionHex !== sessionHex) return
      state.lidProbe[blowerId] = value
      emitter.emit(state.events.RENDER)
    })
    emitter.emit('store:get', probeKey)
  }

  // what the stoker calls a blower: the ids cross the chart as `blower-<id>`
  // series fields, the name only crosses when the worker recorded the row, so
  // until then the settings form and the stats row say the id. The asked marker
  // is set once a name is found, because the row the worker writes for the poll
  // that first mentioned this blower lands right behind this read, and a name
  // that is not there yet is not a name this session has settled on
  function readBlowerName (blowerId) {
    const nameKey = blowerNameConfigKey(blowerId)
    emitter.once('store:get:' + nameKey, (name) => {
      if (name === null) return

      state.configAsked.add(`name:${blowerId}`)
      state.blowerNames[blowerId] = name
      emitter.emit(state.events.RENDER)
    })
    emitter.emit('store:get', nameKey)
  }

  // the settings form fields this store reads back into its own state: a form
  // field named like a state field would otherwise be written into it
  const formKeys = ['stokerIP']

  emitter.on('form-submit:stoker-settings', (formData) => {
    state.errors = []

    const initialStokerIP = state.stokerIP

    for (const [key, value] of formData) {
      if (key.indexOf(TARGET_FIELD_PREFIX) === 0) {
        if (value === '') continue

        const target = Number(value)
        if (!Number.isFinite(target)) {
          state.errors.push(`Target ${value} is not a temperature`)
          continue
        }
        if (state.sessionHex === null) {
          state.errors.push('No session to set a target on')
          continue
        }

        const sensorName = key.slice(TARGET_FIELD_PREFIX.length)
        state.targets[sensorName] = target
        emitter.emit('store:set', targetConfigKey(state.sessionHex, sensorName), target)
        continue
      }

      if (key.indexOf(CONTROL_FIELD_PREFIX) === 0) {
        if (value === '') continue
        if (CONTROL_MODES.indexOf(value) === -1) {
          state.errors.push(`Control mode ${value} is not one of ${CONTROL_MODES.join(', ')}`)
          continue
        }
        if (state.sessionHex === null) {
          state.errors.push('No session to set a control mode on')
          continue
        }

        const sensorName = key.slice(CONTROL_FIELD_PREFIX.length)
        state.control[sensorName] = value
        emitter.emit('store:set', controlConfigKey(state.sessionHex, sensorName), value)
        continue
      }

      if (key.indexOf(LID_ASSIST_FIELD_PREFIX) === 0) {
        if (value === '') continue
        if (LID_ASSIST_MODES.indexOf(value) === -1) {
          state.errors.push(`Lid assist ${value} is not one of ${LID_ASSIST_MODES.join(', ')}`)
          continue
        }
        if (state.sessionHex === null) {
          state.errors.push('No session to set the lid assist on')
          continue
        }

        const blowerId = key.slice(LID_ASSIST_FIELD_PREFIX.length)
        state.assist[blowerId] = value
        emitter.emit('store:set', lidAssistConfigKey(state.sessionHex, blowerId), value)
        continue
      }

      if (key.indexOf(LID_PROBE_FIELD_PREFIX) === 0) {
        if (value === '') continue

        // the reference is named by probe name, not by an assignment: any probe
        // the session has seen can be one, a meat probe with no blower included,
        // which is what makes the row nameable at all
        if (state.latest[value] === undefined || !isSensorField(value)) {
          state.errors.push(`Lid probe ${value} is not a probe this session has seen`)
          continue
        }
        if (state.sessionHex === null) {
          state.errors.push('No session to set the lid probe on')
          continue
        }

        const blowerId = key.slice(LID_PROBE_FIELD_PREFIX.length)
        state.lidProbe[blowerId] = value
        emitter.emit('store:set', lidProbeConfigKey(state.sessionHex, blowerId), value)
        continue
      }

      if (formKeys.indexOf(key) !== -1) {
        if (key === 'stokerIP') {
          if (value === '') continue

          if (!stokerAddress(value)) {
            state.errors.push(`Stoker ip ${value} is not an address`)
            continue
          }
        }

        state[key] = value
      }
    }

    if (initialStokerIP !== state.stokerIP) {
      emitter.emit('store:set', 'stokerIP', state.stokerIP)
      state.errors.push(`Stoker ip changed to ${state.stokerIP}`)
    }
    emitter.emit(state.events.RENDER)
  })

  emitter.on('stoker:not-found', () => {
    addError(`Stoker cannot be found at ${state.stokerIP}`)
    emitter.emit(state.events.RENDER)
  })

  // generic error from the stoker: the worker's message is what says what failed,
  // and a failed write is the user's own control mode not being in effect
  emitter.on('stoker:error', (error) => {
    addError(error && error.message ? error.message : `Stoker at ${state.stokerIP} returned an unexpected response`)
    emitter.emit(state.events.RENDER)
  })

  // One live `session-data` stream per chart
  function startChartData () {
    if (!state.sessionID) return

    if (state.chartStream) {
      state.chartStream()
      state.chartStream = null
    }

    const args = { sessionId: state.sessionID }
    if (state.chartCursor) {
      args.since = new Date(Number(state.chartCursor))
    }

    try {
      state.chartStream = state.rpc.sessionData(
        args,
        (chunk) => {
          collectChunk(chunk)
        },
        (message) => {
          state.errors = []
          state.errors.push(`Session data stream failed: ${message}`)
          emitter.emit(state.events.RENDER)
        }
      )
    } catch (err) {
      state.errors = []
      state.errors.push(`Session data stream failed: ${err.message}`)
      emitter.emit(state.events.RENDER)
    }
  }

  // Fold one chunk into the `latest` map and the chart dataset. Re-delivered
  // points are expected (the worker's cursor rewind), `chartSeen` filters them
  function collectChunk (chunk) {
    if (!state.chartSeen) return

    const dataset = {}
    let newPoints = 0

    for (const point of chunk.sensors) {
      const timestamp = Number(point.timestamp)
      let names = state.chartSeen.get(timestamp)
      if (!names) {
        names = new Set()
        state.chartSeen.set(timestamp, names)
      }
      if (names.has(point.name)) continue
      names.add(point.name)
      newPoints += 1

      state.latest[point.name] = point
      if (!state.lastUpdate || timestamp > Number(state.lastUpdate)) {
        state.lastUpdate = point.timestamp
      }
      if (!state.chartCursor || timestamp > Number(state.chartCursor)) {
        state.chartCursor = point.timestamp
      }

      const blowerId = isBlowerField(point.name) ? blowerFieldId(point.name) : null
      if (blowerId !== null) {
        if (!state.configAsked.has(`blower:${blowerId}`)) readBlowerAssist(blowerId)
        if (!state.configAsked.has(`name:${blowerId}`)) readBlowerName(blowerId)
      } else if (isSensorField(point.name) && !state.configAsked.has(point.name)) {
        readSensorConfig(point.name)
      }

      if (!dataset[point.name]) dataset[point.name] = []
      // chart.js's time scale takes numeric ms when `parsing` is off
      dataset[point.name].push({ x: timestamp, y: point.tempCurrent })
    }

    // nothing new: no redraw, and drop the seen-window below the oldest
    // timestamp a future query can ask for
    if (!newPoints) return

    if (state.chartCursor) {
      const floor = Number(state.chartCursor) - CHART_BACKFILL_MS
      for (const timestamp of state.chartSeen.keys()) {
        if (timestamp < floor) state.chartSeen.delete(timestamp)
      }
    }

    emitter.emit('chart:render', dataset)
    emitter.emit(state.events.RENDER)
  }

  emitter.on('session:clear', () => {
    clearSessionState()
    emitter.emit('chart:clear')
    emitter.emit(state.events.RENDER)
  })

  emitter.on(state.events.SESSION_SET, (session) => {
    if (!session) throw Error('no session provided to `session:set`')
    const { id } = session
    if (id === undefined) throw Error('no id provided to `session:set`')

    // the previous session's live stream is closed by `clearSessionState`, which
    // tells the worker to stop querying for that session
    clearSessionState()
    state.sessionID = id
    emitter.emit('chart:clear')

    // the worker reads `currentSession` when recording datapoints: it tags the
    // series it writes from now on with this session. no session tag means no
    // session to stream or record against, so stop rather than stream the
    // previous session's hex
    try {
      const sessionHex = toHex(id.key)
      state.sessionHex = sessionHex
      emitter.emit('store:set', 'currentSession', sessionHex)
    } catch (err) {
      state.errors = []
      state.errors.push(`Current session could not be tagged: ${err.message}`)
      emitter.emit(state.events.RENDER)
      return
    }

    // reopen only when the chart route is the one rendering: from the
    // session-management tab the stream stays closed until `chart:enable`
    if (state.chartView) startChartData()
    emitter.emit(state.events.RENDER)
  })

  // Chart view rendering: open the live stream (already open: no-op). While it
  // is open the renderer gets a message per chunk the worker reads off the db
  emitter.on('chart:enable', () => {
    state.chartView = true
    if (state.chartStream) return
    if (!state.sessionID) return
    startChartData()
    emitter.emit(state.events.RENDER)
  })

  // Session-management view: close the stream, so the renderer stops receiving
  // from the worker. The cursor and seen-window stay: reopening resumes with
  // `since` at the last timestamp the renderer saw
  emitter.on('chart:disable', () => {
    state.chartView = false
    if (!state.chartStream) return
    state.chartStream()
    state.chartStream = null
  })
}
