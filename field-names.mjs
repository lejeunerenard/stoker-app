// The timeseries field prefixes and config key prefixes are one namespace
// shared across the Bare worker and the browser renderer: `recordStoker` names
// series fields with these, `exportSession` unwraps them, and the renderer
// classifies chart datasets and stats rows by the same strings.
//
// This module is `.mjs` because the type is decided by the extension, not by the
// contents: the Bare worker that imports it compiles a `.js` module as CommonJS
// and fails on the `export`s below, while Node reparses them and only warns
export const BLOWER_FIELD_PREFIX = 'blower-'
export const TARGET_FIELD_PREFIX = 'target-'
export const CONTROL_FIELD_PREFIX = 'control-'
export const TARGET_CONFIG_PREFIX = 'target:'
export const CONTROL_CONFIG_PREFIX = 'control:'
export const SENTINEL_CONFIG_PREFIX = 'sentinel:'
export const LID_TRANSIENT_FIELD_PREFIX = 'lid-transient-'
export const LID_ASSIST_FIELD_PREFIX = 'lidAssist-'
export const LID_ASSIST_CONFIG_PREFIX = 'lid:'
// the food probe to compare an air probe's fall against: `lid:` is per blower and
// says nothing about which probe is the reference, and the poll's blower assignment
// cannot say it either (a meat probe usually has no blower of its own), so it is a
// config row and the only way to name that probe. The row is scoped to the blower
// whose assist it gates so the switch and its reference move together, but the
// probe it names needs no blower assigned to it at all: it is never steered,
// only read, so a meat probe reporting nothing but its name and temperature
// still names here
export const lidProbeConfigKey = (sessionHex, blowerId) => `${LID_ASSIST_CONFIG_PREFIX}${sessionHex}:${blowerId}:probe`

// the settings form field for that row: its value is a probe name the session
// has seen, and the probe named carries no blower of its own most of the time
// - naming it on the form is what configures it, no assignment is involved
export const LID_PROBE_FIELD_PREFIX = 'lidProbe-'

// the lid assist is opt-in: holding a blower off on a heuristic means writing
// under the probe's floor, which is the app taking the grill rather than
// recording it, so a session that never asked for it is never written for
export const LID_ASSIST_LABELS = {
  off: 'Leave the blower alone',
  assist: 'Hold off when the lid is open'
}
export const LID_ASSIST_MODES = Object.keys(LID_ASSIST_LABELS)

// what a blower-linked sensor's stoker is told to do: `auto` writes nothing and
// lets the stoker run its own targeting; the labels are what the form shows
export const CONTROL_MODE_LABELS = {
  auto: 'Let stoker decide',
  on: 'Keep firing',
  off: 'Hold off'
}
export const CONTROL_MODES = Object.keys(CONTROL_MODE_LABELS)

export function isBlowerField (name) {
  return name.indexOf(BLOWER_FIELD_PREFIX) === 0
}

export function isTargetField (name) {
  return name.indexOf(TARGET_FIELD_PREFIX) === 0
}

export function isLidTransientField (name) {
  return name.indexOf(LID_TRANSIENT_FIELD_PREFIX) === 0
}

export function lidTransientSensor (name) {
  return name.slice(LID_TRANSIENT_FIELD_PREFIX.length)
}

export function isSensorField (name) {
  return !isBlowerField(name) && !isTargetField(name) && !isLidTransientField(name)
}

export function blowerFieldId (name) {
  return name.slice(BLOWER_FIELD_PREFIX.length)
}

export function targetFieldSensor (name) {
  return name.slice(TARGET_FIELD_PREFIX.length)
}

export function targetConfigKey (sessionKey, sensorName) {
  return `${TARGET_CONFIG_PREFIX}${sessionKey}:${sensorName}`
}

export function controlConfigKey (sessionKey, sensorName) {
  return `${CONTROL_CONFIG_PREFIX}${sessionKey}:${sensorName}`
}

export function lidAssistConfigKey (sessionKey, blowerId) {
  return `${LID_ASSIST_CONFIG_PREFIX}${sessionKey}:${blowerId}`
}

// an armed hold is persisted beside the sentinel row: a restarted worker has no
// track of its own, and an event it cannot see would be fed back in the middle
// of the fall or left the firebox never running again
export const HOLD_CONFIG_PREFIX = 'hold:'

// a hold belongs to the device, not the cook: like the sentinel row its key is
// not session-scoped, so the worker that comes back after a crash re-enters the
// event it was in
export function holdConfigKey (sensorName) {
  return `${HOLD_CONFIG_PREFIX}${sensorName}`
}

// what the stoker itself calls a blower: the ids cross the chart and the stats
// rows but the names never do, so the settings form and the stats table label a
// blower by id unless this row was written for it
export const BLOWER_NAME_CONFIG_PREFIX = 'blowerName:'

export function blowerNameConfigKey (blowerId) {
  return `${BLOWER_NAME_CONFIG_PREFIX}${blowerId}`
}

// the sentinel last POSTed to a probe is about the device, not about the cook,
// so its key is not session-scoped: a restarted worker or a new session still
// has to know that what the probe reports as its target is the app's doing
export function sentinelConfigKey (sensorName) {
  return `${SENTINEL_CONFIG_PREFIX}${sensorName}`
}
