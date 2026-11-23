// Per-sensor policy: is the blower assigned to this sensor to be held off for a
// lid-open transient. It decides, it does not actuate: the caller writes the
// sentinel the mode asks for. It never reads the ledger either - the recorded
// series carries no `ta`/`tl`/`th` and nothing about what the app wrote - so
// every input is handed in from the poll that is being handled.
//
// Everything is wall clock. The app polls every 5 s, the captured cooks are 21-31
// s apart and a session export can skip minutes, so a rate is degrees per minute
// over elapsed time and a "run of polls" is a run of elapsed time, never a count
// of polls standing in for one.
//
// `auto` means "no claim": for a probe the app already steers that is inert, so
// the caller keeps its own mode; only `off` and `on` say anything about the
// blower. A probe is never handed `auto` expecting the stoker to take it back.
export const WINDOW_MS = 90 * 1000
export const BAND_MIN = 0.5
export const BAND_K = 3
export const SLOPE_FLOOR = 5
export const ARM_COUNT = 2
export const ARM_STEP_K = 3
export const MAX_TRANSIENT_MS = 8 * 60 * 1000
export const PLATEAU_EPS = 4
export const REARM_STABLE_MS = 60 * 1000
export const BAND_WINDOW_MS = 10 * 60 * 1000

export const STEADY = 'steady'
export const ARMED = 'armed'

export const MODE_AUTO = 'auto'
export const MODE_OFF = 'off'
export const MODE_ON = 'on'

export function median (values) {
  const sorted = values.slice().sort()

  return sorted[Math.floor(sorted.length / 2)]
}

// degrees per minute between two readings
export function slope (from, to) {
  const span = (to.timestamp - from.timestamp) / 60000
  if (span <= 0) return null

  return (to.temp - from.temp) / span
}

// how noisy this sensor's own steady readings are: three times the median
// absolute deviation of its step slopes, never below BAND_MIN so a sensor that
// reports the same number every poll does not arm on its own jitter. Only ever
// fed from steady polls: the fall is what makes this meaningless, and it has to
// stay comparable to the fall that follows it
export function noiseBand (steps) {
  if (steps.length < 3) return null

  const mid = median(steps)
  const deviation = median(steps.map((step) => {
    return Math.abs(step - mid)
  }))

  return Math.max(BAND_K * deviation, BAND_MIN)
}

// what a missing gate is for the tests that judge a box rather than claim an
// event: the floor, which is the rate the gate can never be below. A track
// re-entered from a persisted hold has no band of its own, and reading a
// missing gate as `0` would call any non-rise a fall — the event then ends the
// poll the box stalls instead of the poll the plateau is measured at
export function fallRate (gate) {
  if (gate === null) return SLOPE_FLOOR

  return gate
}

export class LidPolicy {
  constructor () {
    this.tracks = new Map()
  }

  // one sensor of one poll: `temp` is its `tc`, `timestamp` is when that poll was
  // read, `target` is the app's target for that sensor name or null, `armed`
  // is what the caller persisted for a hold that was open when it last ran, and
  // `reference` is this poll's answer for the food probe the assist was
  // configured with or null: a meat probe usually reports no blower of its own,
  // so it is handed here on the reading the poll carries, whatever it is
  // assigned to, and only that probe not falling alongside this one makes the
  // fall a lid. Answers `{ name, phase, mode, transient, net, gate, bottom,
  // armedAt, since }`: `mode` is what to steer to, `transient` is the 0/1 for
  // the `lid-transient-` series, `net` is the window slope it judged, `gate` is
  // the rate that counts as a fall for this sensor right now
  observe (sensor) {
    const track = this.track(sensor.name)

    if (!Number.isFinite(sensor.temp) || !Number.isFinite(sensor.timestamp)) {
      // an unplugged probe or a poll without a clock cannot say anything about a
      // rate, and a NaN here would poison the band, the level and the bottom,
      // which is what later decides feeding the blower back. An event in progress
      // is still an event, so it keeps asking for the blower held off
      return {
        name: sensor.name,
        phase: track.phase,
        mode: track.phase === ARMED ? MODE_OFF : MODE_AUTO,
        transient: track.phase === ARMED ? 1 : 0,
        net: null,
        gate: this.gate(track),
        bottom: track.bottom,
        level: track.lastLevel,
        armedAt: track.armedAt,
        since: null
      }
    }

    const at = { timestamp: sensor.timestamp, temp: sensor.temp }
    const target = Number.isFinite(sensor.target) ? sensor.target : null

    // a restarted worker has no track, and an event it cannot see would be
    // answered by feeding the box back in the middle of the fall, so what the
    // caller persisted beside the sentinel row puts the track back where it was.
    // The end tests then decide what to do with it against the fall floor, since
    // a track that was not armed here has no band of its own, and `MAX_TRANSIENT_MS`
    // is what makes a row from an event that is long over end and feed back rather
    // than leave the probe pinned under its floor for the rest of the cook
    if (track.phase === STEADY && Number.isFinite(sensor.armed) && sensor.armed <= at.timestamp) {
      track.phase = ARMED
      track.armedAt = sensor.armed
      track.bottom = at.temp
      track.count = 0
    }

    const gate = this.gate(track)
    const net = this.net(track, at)
    const step = this.step(track, at)

    const decision = {
      name: sensor.name,
      phase: track.phase,
      mode: MODE_AUTO,
      transient: track.phase === ARMED ? 1 : 0,
      net: net,
      gate: gate,
      bottom: track.bottom,
      level: track.lastLevel,
      armedAt: track.armedAt,
      since: this.since(track, at, REARM_STABLE_MS)
    }

    if (track.phase === STEADY) {
      const steep = gate !== null && net !== null && net <= -gate

      // the reference is this poll's answer for the food probe the assist was
      // configured with. The box cooling with its food is the food moved or the
      // whole grill turned off, and neither is the app's business: the fall is
      // a lid only while the reference keeps its pace. A reference with no
      // history of its own cannot say it fell, which leaves the fall the only
      // evidence there is - what the gate and the band were always there for
      const reference = sensor.reference
      const referenceFell = reference !== null && reference !== undefined && (
        reference.phase === ARMED ||
        reference.net !== null && reference.net <= -fallRate(reference.gate)
      )
      const lid = steep && !referenceFell

      // the band is this sensor's steady noise: a step as steep as the rate that
      // counts as a fall is a lid or a ramp, not noise, so it never joins the band
      // and the band does not have to be rebuilt after every event. With no band
      // yet the rate is the floor, which is what keeps a plunge in the first three
      // polls of a track from inflating the band it is then measured against
      if (step !== null && Math.abs(step) < fallRate(gate)) {
        track.steps.push(step)
        track.stepsTo.push(at.timestamp)
      }

      if (lid) track.count += 1
      else {
        track.count = 0
        // where the box was holding itself: a lid has to be answered by feeding
        // back to this level even when the user never set a target, because the
        // device's own `ta` was never recoverable once the app wrote over it
        track.lastLevel = at.temp
      }

      // one poll of three times the fall rate this sensor can produce on its
      // own is not the box cooling, it is the box being opened: waiting for the
      // second such poll would let the blower run inside the plunge
      const plunge = lid && step !== null && step <= -ARM_STEP_K * gate

      if (track.count >= ARM_COUNT || plunge) {
        track.phase = ARMED
        track.armedAt = at.timestamp
        track.bottom = at.temp
        track.count = 0

        // the poll that armed is the one the hold started at, and this poll's
        // reading is the bottom so far: the decision is a snapshot taken before
        // the arm, so it has to be moved down or the disclosure says a hold that
        // started at nothing
        decision.armedAt = track.armedAt
        decision.bottom = track.bottom
      }
    } else {
      track.bottom = Math.min(track.bottom, at.temp)

      // the transient is over once the box is neither falling nor still climbing
      // and is back at or over where the user wants it: a fall that has not
      // bottomed out is not "level", so the window rate is part of the test. The
      // recovery ramp counts as inside the transient, which is what keeps the
      // blower off until the box is back. Against the floor rather than a band
      // this poll's sensor may not have measured yet, so a re-entered track cannot
      // call a level box a fall and end its own event the poll the box stalls
      const falling = net !== null && net <= -fallRate(gate)
      const gaining = decision.since === null ? null : decision.since > PLATEAU_EPS
      const recovered = target === null || at.temp >= target
      const starved = at.timestamp - track.armedAt > MAX_TRANSIENT_MS

      if ((!falling && gaining === false && recovered) || starved) {
        track.phase = STEADY
        track.armedAt = null
        track.bottom = null
        track.count = 0

        // the event is over, so the blower is to run again: the caller feeds the
        // probe back to where it was holding itself, which is the only answer
        // that works for a probe the app has already written over
        decision.mode = MODE_ON
      }
    }

    decision.phase = track.phase
    decision.transient = track.phase === ARMED ? 1 : 0
    if (track.phase === ARMED) decision.mode = MODE_OFF

    track.seen.push(at)
    this.trim(track, at)

    return decision
  }

  forget (name) {
    this.tracks.delete(name)
  }

  track (name) {
    const found = this.tracks.get(name)
    if (found !== undefined) return found

    const fresh = {
      phase: STEADY,
      count: 0,
      steps: [],
      stepsTo: [],
      seen: [],
      armedAt: null,
      bottom: null,
      lastLevel: null
    }
    this.tracks.set(name, fresh)

    return fresh
  }

  // the rate that counts as a fall: the noise band floored at SLOPE_FLOOR, so a
  // sensor with no steady history yet has no claim to make — the arm test needs
  // the measured band to be null then, `fallRate` is what the box tests judge
  // against when it is
  gate (track) {
    const band = noiseBand(track.steps)
    if (band === null) return null

    return Math.max(band, SLOPE_FLOOR)
  }

  // where the box has been going over the trailing window, from the oldest
  // reading still inside it
  net (track, at) {
    const start = at.timestamp - WINDOW_MS
    for (const point of track.seen) {
      if (point.timestamp < start) continue

      if (point.timestamp === at.timestamp) return null

      return slope(point, at)
    }

    return null
  }

  // the same over the rearm window, as degrees rather than a rate: the box is
  // level once it has not gained more than PLATEAU_EPS across it
  since (track, at, ms) {
    const start = at.timestamp - ms
    for (const point of track.seen) {
      if (point.timestamp < start) continue
      if (point.timestamp === at.timestamp) return null

      return at.temp - point.temp
    }

    return null
  }

  step (track, at) {
    if (track.seen.length === 0) return null

    return slope(track.seen[track.seen.length - 1], at)
  }

  // nothing here looks back further than BAND_WINDOW_MS, so a two hour cook costs
  // a two hour buffer rather than the whole cook
  trim (track, at) {
    while (track.seen.length > 0 && at.timestamp - track.seen[0].timestamp > BAND_WINDOW_MS) {
      track.seen.shift()
    }
    while (track.stepsTo.length > 0 && at.timestamp - track.stepsTo[0] > BAND_WINDOW_MS) {
      track.stepsTo.shift()
      track.steps.shift()
    }
  }

  steady (name) {
    const track = this.tracks.get(name)

    return track !== undefined && track.phase === STEADY
  }

  transient (name) {
    const track = this.tracks.get(name)

    return track !== undefined && track.phase === ARMED
  }
}
