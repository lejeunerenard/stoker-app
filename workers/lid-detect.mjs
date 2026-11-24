export const WINDOW_MS = 90 * 1000
export const ARM_STEP_DEG = 8
export const WINDOW_DEG = 10
export const REF_DROP_DEG = 3
export const RECOVER_STEP_DEG = 8
export const STABLE_MS = 60 * 1000
export const MAX_OPEN_MS = 20 * 60 * 1000

export const ROLE_AUTO = 'auto'
export const ROLE_AIR = 'air'
export const ROLE_FOOD = 'food'

export const LID_MODE_AUTO = 'auto'
export const LID_MODE_OFF = 'off'
export const LID_REF_NONE = 'none'

export function lidRole (value) {
  if (value === ROLE_AIR) return ROLE_AIR
  if (value === ROLE_FOOD) return ROLE_FOOD

  return ROLE_AUTO
}

export function lidMode (value) {
  return value === LID_MODE_OFF ? LID_MODE_OFF : LID_MODE_AUTO
}

function stampOf (value) {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return Number(value)

  const number = Number(value)
  if (!Number.isFinite(number)) return null

  return number
}

function inferredRole (sensor) {
  return sensor.blower === null || sensor.blower === undefined ? ROLE_FOOD : ROLE_AIR
}

function reading (sensor, timestamp) {
  if (!Number.isFinite(sensor.tc) || !Number.isFinite(timestamp)) return null

  return { timestamp: timestamp, temp: sensor.tc }
}

function oldest (seen, timestamp, ms) {
  const start = timestamp - ms
  for (const point of seen) {
    if (point.timestamp < start) continue
    if (point.timestamp >= timestamp) return null

    return point
  }

  return null
}

function previous (seen, timestamp) {
  let found = null
  for (const point of seen) {
    if (point.timestamp >= timestamp) break

    found = point
  }

  return found
}

function stepOf (seen, at) {
  const from = previous(seen, at.timestamp)
  if (from === null) return null

  return at.temp - from.temp
}

function netOf (seen, at) {
  const from = oldest(seen, at.timestamp, WINDOW_MS)
  if (from === null) return null

  return at.temp - from.temp
}

function gained (seen, at, ms, min) {
  const start = at.timestamp - ms
  let prev = null
  for (const point of seen) {
    if (point.timestamp >= at.timestamp) continue
    if (prev !== null && point.timestamp > start && point.temp - prev.temp >= min) return true
    prev = point
  }

  return prev !== null && at.temp - prev.temp >= min
}

function trim (seen, timestamp) {
  const start = timestamp - WINDOW_MS
  let drop = 0
  while (drop < seen.length && seen[drop].timestamp < start) drop += 1
  if (drop) seen.splice(0, drop)
}

export class LidDetect {
  constructor () {
    this.tracks = new Map()
    this.roles = new Map()
    this.mode = LID_MODE_AUTO
    this.reference = null
  }

  setRole (name, value) {
    const role = lidRole(value)
    if (role === ROLE_AUTO) this.roles.delete(name)
    else this.roles.set(name, role)
  }

  setMode (value) {
    this.mode = lidMode(value)
  }

  setReference (value) {
    this.reference = value === null || value === undefined ? null : value
  }

  reset () {
    this.tracks.clear()
  }

  roleOf (sensor) {
    const override = this.roles.get(sensor.name)
    if (override !== undefined) return override

    return inferredRole(sensor)
  }

  referenceName (roles, points) {
    if (this.reference === LID_REF_NONE) return null
    if (this.reference !== null) return this.reference

    let best = null
    let bestHistory = -1

    for (const name of roles.keys()) {
      if (roles.get(name) !== ROLE_FOOD) continue

      const history = this.foodHistory(name, points)
      if (history > bestHistory) {
        best = name
        bestHistory = history
        continue
      }

      if (history === bestHistory && String(name) < String(best)) best = name
    }

    return best
  }

  foodHistory (name, points) {
    const track = this.tracks.get(name)
    const held = track === undefined ? 0 : track.seen.length
    const point = points.get(name)
    if (point === undefined || point === null) return held

    return held + 1
  }

  seed (name, state) {
    if (state === null || state === undefined) return

    const armedAt = stampOf(state.armedAt)
    if (armedAt === null) return

    const track = this.track(name)
    track.armed = 1
    track.armedAt = armedAt
  }

  observe (poll, timestamp) {
    const stamp = stampOf(timestamp)
    const claimable = this.mode !== LID_MODE_OFF
    const roles = new Map()
    const points = new Map()

    const stoker = poll.stoker || {}
    for (const sensor of stoker.sensors || []) {
      const name = sensor.name
      if (roles.has(name)) continue

      roles.set(name, this.roleOf(sensor))
      points.set(name, reading(sensor, stamp))
    }

    const reference = this.referenceName(roles, points)
    const refAt = reference === null ? null : points.get(reference)
    let refNet = null
    if (refAt !== undefined && refAt !== null) refNet = netOf(this.track(reference).seen, refAt)

    let anyAir = false
    let open = 0
    const perProbe = []

    for (const name of roles.keys()) {
      const role = roles.get(name)
      const at = points.get(name)
      const track = this.track(name)
      const step = at === null ? null : stepOf(track.seen, at)
      const net = at === null ? null : netOf(track.seen, at)
      let reason = null
      let armed = 0
      let armedAt = null

      if (role === ROLE_AIR) {
        anyAir = true

        if (claimable) {
          armed = track.armed
          armedAt = track.armedAt

          if (armed === 0) {
            const plunging = step !== null && step <= -ARM_STEP_DEG
            const falling = net !== null && net <= -WINDOW_DEG

            if (plunging || falling) {
              if (refNet === null) reason = reference === null ? 'no-reference' : 'reference-history'
              else if (refNet <= -REF_DROP_DEG) reason = 'reference-fell'
              else {
                track.armed = 1
                track.armedAt = at.timestamp
                armedAt = at.timestamp
                armed = 1
                reason = plunging ? 'plunge' : 'window'
              }
            }
          } else if (at !== null) {
            const starved = at.timestamp - track.armedAt > MAX_OPEN_MS
            const falling = net !== null && net <= -WINDOW_DEG
            const gaining = gained(track.seen, at, STABLE_MS, RECOVER_STEP_DEG)

            if (starved) {
              track.armed = 0
              track.armedAt = null
              reason = 'cap'
            } else if (net !== null && !falling && !gaining) {
              track.armed = 0
              track.armedAt = null
              reason = 'plateau'
            }
          }
        }
      }

      if (at !== null) {
        const last = track.seen.length === 0 ? null : track.seen[track.seen.length - 1]
        if (last === null || at.timestamp > last.timestamp) {
          track.seen.push(at)
          trim(track.seen, at.timestamp)
        }
      }

      if (armed === 1) open = 1

      perProbe.push({
        name: name,
        role: role,
        armed: armed,
        net: net,
        refNet: refNet,
        step: step,
        armedAt: armedAt,
        reason: reason
      })
    }

    const usable = refAt !== undefined && refAt !== null
    const noReference = reference === null || !usable
    if (open === 0 && !(claimable && anyAir && usable)) open = null

    return {
      open: open,
      noReference: noReference,
      perProbe: perProbe
    }
  }

  track (name) {
    const found = this.tracks.get(name)
    if (found !== undefined) return found

    const fresh = { name: name, seen: [], armed: 0, armedAt: null }
    this.tracks.set(name, fresh)

    return fresh
  }
}
