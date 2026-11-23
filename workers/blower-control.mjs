import { targetConfigKey, controlConfigKey, lidAssistConfigKey, lidProbeConfigKey, holdConfigKey, sentinelConfigKey, blowerNameConfigKey, CONTROL_MODES } from '../field-names.mjs'
import { LidPolicy, MODE_OFF, MODE_ON } from './lid-policy.mjs'

// The stoker runs a blower while any probe assigned to it reads under that
// probe's `ta`, so the app steers the blower it owns by writing `ta<id>`: the
// probe target is the device's control channel, not the cook's target. `auto`
// never writes, which leaves the stoker's own targeting alone but does NOT give
// back a `ta` the app already overwrote — the app knows the device's own target
// exactly once, at seed time, and only for the session that seeded it. So `auto`
// is inert in the sense of "no new write", and nothing may move a steered probe
// to it expecting the stoker to take over
export const ON_MARGIN = 75
export const MIN_TARGET = 32
export const MAX_STEER_ATTEMPTS = 3

// what `ta<id>` has to be for a mode: `off` posts under the probe's own floor so
// no reading can satisfy `tc < ta`, `on` posts above the app target so the device
// feeds up to it and stops itself, capped at the probe's high limit because
// nothing outside `tl..th` is known to be taken and a value the window refused
// would leave the app believing it wrote what it did not. `auto`, an unknown
// mode and `on` with no app target post nothing
export function sentinel (mode, sensor, appTarget) {
  if (mode === 'auto') return null
  if (mode === 'off') return (sensor.tl ?? MIN_TARGET) - 1
  if (mode !== 'on') return null

  if (appTarget === null || !Number.isFinite(appTarget)) return null

  const feed = appTarget + ON_MARGIN
  if (sensor.th === null || !Number.isFinite(sensor.th)) return feed

  return Math.min(feed, sensor.th)
}

// an `Error` is not encodable to the bridge, so what surfaces is text
export function errorMessage (err) {
  if (err instanceof Error) return err.code ? `${err.code} ${err.message}` : err.message

  return String(err)
}

export class BlowerControl {
  constructor () {
    // probe id -> { ta, attempts } for the sentinel whose writes keep being
    // rejected: a device that will not take a write is tried a bounded number of
    // times for that sentinel instead of POSTed every poll
    this.attempts = new Map()
    // probe id -> the app target last reported as outside the device's window,
    // so a target the app cannot express is said once per change and not every
    // poll
    this.noticed = new Map()
    // the lid policy runs per process like the budgets above: it only ever holds
    // a bounded window of readings per sensor
    this.lid = new LidPolicy()
    // probe name -> the last value the app wrote to that probe but could not
    // record: the sentinel row is what says the app owns a channel and what
    // "unchanged" is judged against, so while the row is missing the app keeps
    // its own copy or the feed back at the end of a hold is lost, the firebox
    // stops for the rest of the cook, and every poll re-POSTs the floor
    this.unrecorded = new Map()
    // blower id -> the running state last disagreed with the stoker's own
    // targets, so a device that disagrees every poll is said once per change
    // rather than once per poll
    this.diverged = new Map()
    // blower id -> the food reference its assist was configured with but that
    // polls keep missing: the switch was asked for and is quietly not doing
    // what it was asked for, so the miss is said once per change of reference
    this.missing = new Map()
  }

  // a `stoker:setip` is a different grill: probe names may repeat across devices
  // but the box, its channels and its levels do not, so none of what the app
  // learned about this one is carried over
  reset () {
    this.lid = new LidPolicy()
    this.attempts = new Map()
    this.noticed = new Map()
    this.unrecorded = new Map()
    this.missing = new Map()
    this.diverged = new Map()
  }

  // the poll's sensors name both the config keys and the ids to write, so a mode
  // is only ever applied to the probe that reported it, and a probe with no
  // blower assigned is never written. the sentinel row is what the app last
  // wrote to that probe, so "unchanged" is a fact about the device that
  // survives a restart, and the reads are one snapshot link so a session switch
  // or target edit queued ahead of this poll cannot be walked over. `attempts`
  // and `noticed` are per-process: a restart gets a fresh budget and re-announces
  // what it is about, which is honest because the row itself is in the ledger.
  // never call this from inside a `Store` write-queue link: `snapshot` and the
  // sentinel `set` chain onto that same queue and would wait behind the link
  // they are running in. The lid policy is consulted for every blower-assisted
  // probe of the poll and for every probe an assisted blower names as its food
  // reference, whatever blower those report - a meat probe usually reports none
  // and needs none configured - and its `off`/`on` claim overrides the session's
  // mode for that poll: `timestamp` is the wall clock this poll was recorded at,
  // which is what its rates are judged by
  async apply (store, data, write, timestamp) {
    // the worker hands this poll a `Date`, a ledger replay hands it the number
    // the compact-encoded column carried, and the policy's rates are degrees per
    // minute over elapsed time, so the clock is judged in one unit. The series
    // this poll is recorded into takes the clock as a date, which is why both
    // units are kept
    const at = timestamp instanceof Date ? timestamp.getTime() : timestamp
    const stamp = timestamp instanceof Date ? timestamp : new Date(at)
    const applied = []
    const errors = []
    const decisions = []

    // every probe the poll carries, not just the ones with a blower: a food
    // reference probe is configured by name and usually reports no blower at
    // all, so it has to be findable here even though only the blower-assisted
    // probes are ever steered
    const allSensors = data.stoker.sensors || []
    const reported = allSensors.filter((sensor) => sensor.blower)
    if (!reported.length) return { applied, errors, decisions }

    // one name owns one track and one sentinel row, so a poll reporting the same
    // name for two probes cannot be steered at all: one write would be taken as
    // the other's intent
    const names = reported.map((sensor) => sensor.name)
    const shared = names.filter((name, i) => {
      return names.indexOf(name) === i && names.lastIndexOf(name) !== i
    })

    // every blower this poll speaks about: the ids the probes are assigned to,
    // plus the ones the stoker lists, because a poll that lists a blower without
    // carrying a probe set to it still names it, and the lid assist is read for
    // the assignment the probes report
    const listed = data.stoker.blowers || []
    const blowers = []
    for (const sensor of reported) {
      if (blowers.indexOf(sensor.blower) === -1) blowers.push(sensor.blower)
    }
    for (const blower of listed) {
      if (blowers.indexOf(blower.id) === -1) blowers.push(blower.id)
    }

    // the session the poll's config keys were read for: the decisions this poll
    // makes belong to it, and a session switch queued between `recordStoker` and
    // here would otherwise tag this poll's transient into the session being
    // switched to, which never saw the hold
    let sessionKey = null
    const config = await store.snapshot((currentSession) => {
      sessionKey = currentSession

      const keys = []
      for (const sensor of allSensors) {
        keys.push(targetConfigKey(sessionKey, sensor.name))
        keys.push(holdConfigKey(sensor.name))
        if (!sensor.blower) continue
        keys.push(controlConfigKey(sessionKey, sensor.name))
        keys.push(sentinelConfigKey(sensor.name))
      }
      // the reference is read per blower because the assist is a blower fact;
      // the probe it names by is only known after this read, and the rows that
      // probe would need are already declared above for every probe the poll
      // carries, blower-assigned or not
      for (const blower of blowers) {
        keys.push(lidAssistConfigKey(sessionKey, blower))
        keys.push(blowerNameConfigKey(blower))
        keys.push(lidProbeConfigKey(sessionKey, blower))
      }

      return keys
    })

    for (const name of shared) {
      errors.push({
        sensorId: null,
        blowerId: null,
        mode: null,
        ta: null,
        message: `${name} is reported by more than one probe, so nothing is steered for it`
      })
    }

    const steered = reported.filter((sensor) => {
      return shared.indexOf(sensor.name) === -1
    })

    // the assist is a blower fact, not a probe fact: `on` is derived across every
    // probe assigned to a blower, and an opt-in that could be set on one probe of
    // a two-probe blower and not the other would be a switch that sometimes does
    // nothing. A blower with no assist key is inert
    const assisted = new Set()
    for (const sensor of steered) {
      if (config[lidAssistConfigKey(sessionKey, sensor.blower)] === 'assist') assisted.add(sensor.blower)
    }

    // the food probe each assisted blower was configured with, as the entry this
    // poll carries for it: it is named by name, not by an assignment, so it is
    // looked for among all the poll's sensors - a meat probe usually reports no
    // blower of its own and needs none configured, it steers nothing and owns no
    // sentinel, its reading only has to say whether the box's fall kept its food
    // falling too
    const referenced = new Map()
    for (const sensor of steered) {
      if (!assisted.has(sensor.blower) || referenced.has(sensor.blower)) continue

      const refName = config[lidProbeConfigKey(sessionKey, sensor.blower)]
      if (refName === null || refName === undefined) continue

      const found = allSensors.filter((other) => {
        return other.name === refName
      })

      if (!found.length) {
        // the switch was asked for and is quietly not doing what it was asked
        // for: said once per change of reference, then the fall is judged on the
        // air probe alone rather than the assist doing nothing at all
        if (this.missing.get(sensor.blower) !== refName) {
          this.missing.set(sensor.blower, refName)
          errors.push({
            sensorId: null,
            blowerId: sensor.blower,
            mode: null,
            ta: null,
            message: `${refName} is the lid reference ${sensor.blower} was configured with but this poll reports no such probe, so the fall is judged on the air probe alone`
          })
        }
        continue
      }

      if (steered.some((other) => {
        return other.name === refName
      })) {
        // comparing a probe's fall to the fall of the same probe would refuse
        // every fall forever: the reference has to be a probe of its own, so
        // the row is dropped and the fall falls back to the air probe alone
        if (this.missing.get(sensor.blower) !== refName) {
          this.missing.set(sensor.blower, refName)
          errors.push({
            sensorId: null,
            blowerId: sensor.blower,
            mode: null,
            ta: null,
            message: `${refName} is a probe of ${sensor.blower}, the blower that names it as its own lid reference, so the reference is dropped and the fall is judged on the air probe alone`
          })
        }
        continue
      }

      referenced.set(sensor.blower, found[0])
      this.missing.delete(sensor.blower)
    }

    const claims = new Map()

    // reference probes read into the policy first: the arm test of a blower's
    // probes is gated by what the reference said for this same poll, and a name
    // is observed once a poll whatever role it plays - a probe that is both a
    // steered probe of one blower and another blower's reference is observed as
    // the reference and its claim is then simply the steered one's claim
    const watched = new Set()
    for (const blower of blowers) {
      const reference = referenced.get(blower)
      if (reference === undefined || watched.has(reference.name)) continue
      watched.add(reference.name)
      claims.set(reference.name, this.lid.observe({
        name: reference.name,
        timestamp: at,
        temp: reference.tc,
        target: config[targetConfigKey(config.sessionKey, reference.name)],
        armed: config[holdConfigKey(reference.name)]
      }))
    }

    for (const sensor of steered) {
      if (watched.has(sensor.name)) continue
      const referenceSensor = referenced.get(sensor.blower)
      claims.set(sensor.name, this.lid.observe({
        name: sensor.name,
        timestamp: at,
        temp: sensor.tc,
        target: config[targetConfigKey(config.sessionKey, sensor.name)],
        armed: config[holdConfigKey(sensor.name)],
        reference: referenceSensor === undefined ? null : claims.get(referenceSensor.name)
      }))
    }

    if (sessionKey === null) return { applied, errors, decisions }

    // what this poll's claims say about each blower: `holding` names the probe
    // the hold hangs on, earliest armed first so the disclosure says one time,
    // and `closing` marks the blowers a transient ended on. A blower with a
    // probe still armed stays held whatever another probe of it claims
    const holding = new Map()
    const closing = new Set()
    for (const sensor of steered) {
      const claim = claims.get(sensor.name)
      if (claim.mode === MODE_OFF) {
        const found = holding.get(sensor.blower)
        if (found === undefined || claim.armedAt < found.armedAt) {
          holding.set(sensor.blower, { name: sensor.name, armedAt: claim.armedAt })
        }
      } else if (claim.mode === MODE_ON) {
        closing.add(sensor.blower)
      }
    }

    for (const sensor of steered) {
      const own = config[targetConfigKey(sessionKey, sensor.name)]
      const userMode = config[controlConfigKey(sessionKey, sensor.name)]
      let mode = userMode === null || CONTROL_MODES.indexOf(userMode) === -1 ? 'auto' : userMode

      const claim = claims.get(sensor.name)
      const assist = assisted.has(sensor.blower)
      const held = assist && holding.has(sensor.blower)

      // the restore is authorized iff the app owns the channel, and the sentinel
      // row is what says it took it: a probe that joined the blower mid-hold or
      // whose `sw` moved has no row, and inventing a feed level for it would be
      // M2's forbidden verb - and would then record a row that makes every later
      // session seed its target from the app's number instead of the device's.
      // The marker covers the one case the row cannot state: the stoker took the
      // write but the row could not be written, so without it the feed back is
      // lost and the firebox never runs again for the rest of the cook
      const sentinelKey = sentinelConfigKey(sensor.name)
      const owned = config[sentinelKey] !== null || this.unrecorded.has(sensor.name)
      const fed = assist && !held && closing.has(sensor.blower) && owned
      if (held) mode = 'off'
      else if (fed && mode !== 'off') mode = 'on'

      // a row the app could not write converges only when the app writes it
      // again, and the app stops writing once the device sits where it asked -
      // so the marker gets a retry of its own, with no actuation. Without it a
      // lost row plus a restart hands a control channel the app wrote back to
      // `seedTargets`, which would seed the next session's target of truth from
      // the app's number instead of the device's
      if (config[sentinelKey] === null && this.unrecorded.has(sensor.name)) {
        const retried = this.unrecorded.get(sensor.name)
        try {
          await store.set(sentinelKey, retried)
          config[sentinelKey] = retried
          this.unrecorded.delete(sensor.name)
        } catch (err) {
          errors.push({
            sensorId: sensor.id,
            blowerId: sensor.blower,
            mode: null,
            ta: null,
            message: `the row ${sensor.name} is still being written for could not be recorded: ${errorMessage(err)}`
          })
        }
      }

      // where to feed this probe: the user's target when they set one, otherwise
      // where this probe's own box was holding itself. Only a blower whose
      // transient just closed is fed back, and only for channels the app owns
      const fallback = fed ? claim.level : null
      const feed = own === null || !Number.isFinite(own) ? fallback : own
      const ta = sentinel(mode, sensor, feed)

      const holder = holding.get(sensor.blower)
      const holdKey = holdConfigKey(sensor.name)
      decisions.push({
        name: sensor.name,
        blowerId: sensor.blower,
        timestamp: at,
        assist: assist,
        mode,
        ta,
        holdBy: assist && holder !== undefined ? holder.name : null,
        // the time the hold started, from the probe the hold hangs on: a co-probe
        // of a held blower owns no `hold:` row of its own, so its own row would
        // say nothing, and after a restart the holder's `armedAt` IS the value
        // the persisted row carried
        holdAt: assist && holder !== undefined ? holder.armedAt : config[holdKey],
        unrecorded: this.unrecorded.has(sensor.name),
        phase: claim.phase,
        transient: claim.transient,
        net: claim.net,
        gate: claim.gate,
        level: claim.level,
        bottom: claim.bottom,
        armedAt: claim.armedAt
      })

      // an armed hold is recorded beside the sentinel row so the worker that
      // comes back after a crash re-enters the event it was in, and the row is
      // cleared once the event is over. Only an assisted blower has a hold: an
      // inert one saw the fall but the app did nothing about it, and the row is
      // what tells a restarted worker the blower is the app's to bring back
      const armed = assist && claim.transient === 1 ? claim.armedAt : null
      if (config[holdKey] !== armed) {
        try {
          await store.set(holdKey, armed)
          config[holdKey] = armed
        } catch (err) {
          errors.push({
            sensorId: sensor.id,
            blowerId: sensor.blower,
            mode: null,
            ta: null,
            message: `the hold ${sensor.name} is being held for could not be recorded: ${errorMessage(err)}`
          })
        }
      }

      if (ta === null) continue

      // only `on` asks for a feed level: `off` posts under the floor and nothing is
      // being fed to a limit, so an invented level is not its business
      if (mode === 'on' && sensor.th !== null && Number.isFinite(sensor.th) && feed > sensor.th) {
        if (this.noticed.get(sensor.id) !== feed) {
          this.noticed.set(sensor.id, feed)
          // the number is the user's own when they set one, and the box's own
          // level when they did not: the message never calls an invented level a
          // target the user typed
          const over = own === null || !Number.isFinite(own)
            ? `${sensor.name} was holding at ${feed}`
            : `${sensor.name} target ${own}`
          errors.push({
            sensorId: sensor.id,
            blowerId: sensor.blower,
            mode,
            ta,
            message: `${over} is over its ${sensor.th} high limit, the stoker is fed to the limit instead`
          })
        }
      } else {
        this.noticed.delete(sensor.id)
      }

      const key = sentinelConfigKey(sensor.name)
      // the row says what the app last asked the probe for and the poll says what
      // the probe has: agreeing on both is what means there is nothing to write.
      // A row the probe is not sitting at is a write taken out of band or clamped
      // away, and the app re-steers it under the same budget, because a device
      // that will not move must not be POSTed every poll. When the row could not
      // be written the app's own copy is what says it owns the channel, so the
      // unchanged test still works and a poll does not re-POST the floor
      const asked = config[key] !== null ? config[key] : this.unrecorded.get(sensor.name)
      const sitting = sensor.ta === ta

      if (asked === ta && sitting) {
        this.attempts.delete(sensor.id)
        continue
      }

      const failing = this.attempts.get(sensor.id)
      const exhausted = failing !== undefined && failing.ta === ta &&
        failing.attempts >= MAX_STEER_ATTEMPTS
      if (exhausted) continue

      try {
        await write(sensor.id, ta)
      } catch (err) {
        const attempts = failing !== undefined && failing.ta === ta
          ? failing.attempts + 1
          : 1

        this.attempts.set(sensor.id, { ta, attempts })

        if (attempts === MAX_STEER_ATTEMPTS) {
          errors.push({
            sensorId: sensor.id,
            blowerId: sensor.blower,
            mode,
            ta,
            message: `${sensor.name} stopped being steered after ${attempts} writes the stoker did not take: ${errorMessage(err)}`
          })
        } else {
          errors.push({
            sensorId: sensor.id,
            blowerId: sensor.blower,
            mode,
            ta,
            message: errorMessage(err)
          })
        }

        continue
      }

      // recording the write is a queue link of its own: losing it must not
      // abandon the rest of this poll's actuation. It does mean the app cannot
      // tell from the ledger that it owns this channel, so the marker keeps the
      // feed back from being lost at the end of a hold until a later poll
      // records the row again
      try {
        await store.set(key, ta)
        this.unrecorded.delete(sensor.name)
      } catch (err) {
        this.unrecorded.set(sensor.name, ta)
        errors.push({
          sensorId: sensor.id,
          blowerId: sensor.blower,
          mode,
          ta,
          message: `the stoker took ${sensor.name}'s write but it could not be recorded: ${errorMessage(err)}`
        })
      }

      if (asked === ta && !sitting) {
        const attempts = failing !== undefined && failing.ta === ta ? failing.attempts + 1 : 1
        this.attempts.set(sensor.id, { ta, attempts })

        if (attempts === 1) {
          errors.push({
            sensorId: sensor.id,
            blowerId: sensor.blower,
            mode,
            ta,
            message: `${sensor.name} is not at the ${ta} the app asked for, steering it again`
          })
        }
      } else {
        this.attempts.delete(sensor.id)
      }

      applied.push({ sensorId: sensor.id, blowerId: sensor.blower, ta, mode, transient: claims.get(sensor.name).transient })
    }

    // the transient this poll decided, recorded as its own series beside the
    // poll it was recorded at: most polls write nothing to the stoker, so the
    // chart and the disclosure cannot read a transient out of `applied`. A
    // failed series write leaves the actuation of this poll alone
    try {
      await store.recordLidTransient(decisions, stamp, sessionKey)
    } catch (err) {
      errors.push({
        sensorId: null,
        blowerId: null,
        mode: null,
        ta: null,
        message: `the lid transient this poll decided could not be recorded: ${errorMessage(err)}`
      })
    }

    for (const blower of listed) {
      const nameKey = blowerNameConfigKey(blower.id)
      if (blower.name === undefined || blower.name === null || config[nameKey] === blower.name) continue

      try {
        await store.set(nameKey, blower.name)
        config[nameKey] = blower.name
      } catch (err) {
        errors.push({
          sensorId: null,
          blowerId: blower.id,
          mode: null,
          ta: null,
          message: `the name ${blower.id} is called by could not be recorded: ${errorMessage(err)}`
        })
      }
    }

    // what the stoker says the blower did against what its own report says it
    // did: the stoker runs a blower while any probe set to it reads under that
    // probe's target, and every decision the app makes about a blower is made
    // through that rule. A poll that disagrees is not the app being behind on a
    // write - both numbers are this same poll's - it is the app's model of the
    // device being wrong about a grill it is steering, which is a bug the user
    // has to see rather than a hold that quietly did nothing. Only a blower the
    // app took a channel of is read: an un-steered blower is the device's own
    // targeting, and the app has nothing to contradict about it
    for (const blower of listed) {
      const probes = reported.filter((sensor) => {
        return sensor.blower === blower.id
      })
      if (!probes.length) continue

      const taken = probes.some((sensor) => {
        return config[sentinelConfigKey(sensor.name)] !== null || this.unrecorded.has(sensor.name)
      })
      if (!taken) continue

      const running = blower.on === null || blower.on === undefined ? null : blower.on === 1 || blower.on === true
      if (running === null) continue

      // a probe that reports no reading or no target cannot say the blower is
      // being fed: reading `null` as a temperature would accuse an unplugged
      // probe of holding the firebox running on a grill that is idle
      const measurable = probes.filter((sensor) => {
        return Number.isFinite(sensor.tc) && Number.isFinite(sensor.ta)
      })
      const unreadable = probes.filter((sensor) => {
        return !Number.isFinite(sensor.tc) || !Number.isFinite(sensor.ta)
      })
      const asked = measurable.some((sensor) => {
        return sensor.tc < sensor.ta
      })
      if (asked === running) {
        this.diverged.delete(blower.id)
        continue
      }
      if (this.diverged.get(blower.id) === running) continue
      this.diverged.set(blower.id, running)

      const quoted = []
      if (measurable.length) quoted.push(measurable.map((sensor) => `${sensor.name} at ${sensor.tc} against its ${sensor.ta}`).join(', '))
      if (unreadable.length) quoted.push(`${unreadable.map((sensor) => sensor.name).join(', ')} report no reading or no target`)
      const reading = quoted.join('; ')
      const name = blower.name === undefined || blower.name === null ? blower.id : `${blower.name} (${blower.id})`
      errors.push({
        sensorId: null,
        blowerId: blower.id,
        mode: null,
        ta: null,
        message: `${name} is reported ${running ? 'running' : 'idle'} while the stoker's own report of it says ${asked ? 'running' : 'idle'}: ${reading}`
      })
    }

    return { applied, errors, decisions }
  }
}
