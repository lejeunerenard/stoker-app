import { targetConfigKey } from '../field-names.mjs'

export const MIN_TARGET = 32
export const ON_MARGIN = 75

function offSentinel (sensor) {
  return (Number.isFinite(sensor.tl) ? sensor.tl : MIN_TARGET) - 1
}

function onSentinel (sensor, appTarget) {
  if (Number.isFinite(sensor.th)) return sensor.th

  const base = Number.isFinite(appTarget) ? appTarget : sensor.tc

  return Number.isFinite(base) ? base + ON_MARGIN : null
}

export function blowerSentinel (mode, sensor, appTarget) {
  if (mode === 'off') return offSentinel(sensor)

  if (mode === 'auto') return Number.isFinite(appTarget) ? appTarget : null

  if (mode === 'on') return onSentinel(sensor, appTarget)

  if (mode === 'app') {
    if (!Number.isFinite(appTarget)) return null

    if (!Number.isFinite(sensor.tc)) return null

    return sensor.tc < appTarget ? onSentinel(sensor, appTarget) : offSentinel(sensor)
  }

  return null
}

export async function applyBlowerModes (store, stoker, modes, data) {
  const applied = []
  const refused = []

  if (!stoker) return { applied, refused }

  const sessionKey = await store.sessionKey()

  const sensors = data.stoker.sensors || []
  const writes = {}
  const pending = []

  for (const sensor of sensors) {
    if (!sensor.blower) continue

    const mode = modes.get(sensor.blower)
    if (mode === null || mode === undefined) continue

    const appTarget = sessionKey === null
      ? null
      : await store.get(targetConfigKey(sessionKey, sensor.name))
    const desired = blowerSentinel(mode, sensor, appTarget)
    if (desired === null) continue

    if (await store.getSentinel(sensor.name) === desired) continue

    writes[sensor.id] = desired
    pending.push({ name: sensor.name, sentinel: desired })
  }

  if (!pending.length) return { applied, refused }

  try {
    await stoker.setTargets(writes)
  } catch (err) {
    for (const entry of pending) refused.push(entry)

    return { applied, refused }
  }

  for (const entry of pending) {
    await store.setSentinel(entry.name, entry.sentinel)
    applied.push(entry)
  }

  return { applied, refused }
}
