import { targetConfigKey } from '../field-names.mjs'

export const MIN_TARGET = 32
export const ON_MARGIN = 75

export function blowerSentinel (mode, sensor, appTarget) {
  if (mode === 'off') return (Number.isFinite(sensor.tl) ? sensor.tl : MIN_TARGET) - 1

  if (mode === 'auto') return Number.isFinite(appTarget) ? appTarget : null

  if (mode !== 'on') return null

  if (Number.isFinite(sensor.th)) return sensor.th

  const base = Number.isFinite(appTarget) ? appTarget : sensor.tc

  return Number.isFinite(base) ? base + ON_MARGIN : null
}

export async function applyBlowerModes (store, stoker, modes, data) {
  const applied = []
  const refused = []

  if (!stoker) return { applied, refused }

  const sessionKey = await store.sessionKey()

  const sensors = data.stoker.sensors || []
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

    try {
      await stoker.setTarget(sensor.id, desired)
    } catch (err) {
      refused.push({ name: sensor.name, sentinel: desired })
      continue
    }

    await store.setSentinel(sensor.name, desired)
    applied.push({ name: sensor.name, sentinel: desired })
  }

  return { applied, refused }
}
