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
export const TARGET_CONFIG_PREFIX = 'target:'
export const STOKER_TARGET_FIELD_PREFIX = 'stoker-target-'
export const LID_OPEN_FIELD = 'lid-open'

export function isBlowerField (name) {
  return name.indexOf(BLOWER_FIELD_PREFIX) === 0
}

export function isTargetField (name) {
  return name.indexOf(TARGET_FIELD_PREFIX) === 0
}

export function isStokerTargetField (name) {
  return name.indexOf(STOKER_TARGET_FIELD_PREFIX) === 0
}

export function isLidOpenField (name) {
  return name === LID_OPEN_FIELD
}

export function isSensorField (name) {
  return !isBlowerField(name) && !isTargetField(name) && !isStokerTargetField(name) && !isLidOpenField(name)
}

export function lidOpenStateKey (sensorName) {
  return `${LID_OPEN_FIELD}:${sensorName}`
}

export function lidOpenSensorFromKey (key) {
  return key.slice(LID_OPEN_FIELD.length + 1)
}

// the prefix that bounds the lid state rows in the config namespace: `configRows`
// asks for it, and a row key built by `lidOpenStateKey` is found by it and read
// back by `lidOpenSensorFromKey`
export const LID_OPEN_STATE_PREFIX = `${LID_OPEN_FIELD}:`

export function blowerFieldId (name) {
  return name.slice(BLOWER_FIELD_PREFIX.length)
}

export function targetConfigKey (sessionKey, sensorName) {
  return `${TARGET_CONFIG_PREFIX}${sessionKey}:${sensorName}`
}

// what the stoker itself calls a blower: the ids cross the chart and the stats
// rows but the names never do, so the stats table labels a blower by id unless
// this row was written for it
export const BLOWER_NAME_CONFIG_PREFIX = 'blowerName:'

export function blowerNameConfigKey (blowerId) {
  return `${BLOWER_NAME_CONFIG_PREFIX}${blowerId}`
}

export const LID_MODE_CONFIG_KEY = 'lid-mode'
export const LID_REF_CONFIG_KEY = 'lid-ref'
export const LID_AIR_CONFIG_PREFIX = 'lid-air:'

export function lidAirConfigKey (sensorName) {
  return `${LID_AIR_CONFIG_PREFIX}${sensorName}`
}

export function lidSensorFromAirKey (key) {
  return key.slice(LID_AIR_CONFIG_PREFIX.length)
}

export const BLOWER_MODE_CONFIG_PREFIX = 'blower-mode:'

export function blowerModeConfigKey (blowerId) {
  return `${BLOWER_MODE_CONFIG_PREFIX}${blowerId}`
}

export function blowerModeFromKey (key) {
  return key.slice(BLOWER_MODE_CONFIG_PREFIX.length)
}

export const BLOWER_MODES = ['auto', 'on', 'off', 'app']

export const BLOWER_SENTINEL_CONFIG_PREFIX = 'blower-sentinel:'

export function blowerSentinelConfigKey (sensorName) {
  return `${BLOWER_SENTINEL_CONFIG_PREFIX}${sensorName}`
}

export function blowerSentinelSensorFromKey (key) {
  return key.slice(BLOWER_SENTINEL_CONFIG_PREFIX.length)
}
