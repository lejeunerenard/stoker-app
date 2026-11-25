import test from 'tape'
import {
  BLOWER_FIELD_PREFIX,
  TARGET_FIELD_PREFIX,
  STOKER_TARGET_FIELD_PREFIX,
  LID_OPEN_FIELD,
  LID_OPEN_STATE_PREFIX,
  LID_AIR_CONFIG_PREFIX,
  TARGET_CONFIG_PREFIX,
  isBlowerField,
  blowerFieldId,
  isTargetField,
  isStokerTargetField,
  isSensorField,
  isLidOpenField,
  lidOpenStateKey,
  lidOpenSensorFromKey,
  lidAirConfigKey,
  lidSensorFromAirKey,
  BLOWER_MODE_CONFIG_PREFIX,
  blowerModeConfigKey,
  blowerModeFromKey,
  BLOWER_SENTINEL_CONFIG_PREFIX,
  blowerSentinelConfigKey,
  blowerSentinelSensorFromKey,
  BLOWER_MODES
} from '../field-names.mjs'

const blower = `${BLOWER_FIELD_PREFIX}500000002BEE5C3A`
const sessionTarget = `${TARGET_FIELD_PREFIX}BGE_Temp`
const deviceTarget = `${STOKER_TARGET_FIELD_PREFIX}BGE_Temp`

test('field names - a field is exactly one kind', (t) => {
  t.equal(isSensorField('BGE_Temp'), true, 'a bare sensor name is a sensor field')
  t.equal(isBlowerField(blower), true, 'the blower flag keeps its prefix')
  t.equal(isTargetField(sessionTarget), true, 'the session target keeps its prefix')
  t.equal(isStokerTargetField(deviceTarget), true, 'the device target keeps its prefix')

  t.equal(isSensorField(blower), false, 'a blower flag is never a sensor')
  t.equal(isSensorField(sessionTarget), false, 'the session target is never a sensor')
  t.equal(isSensorField(deviceTarget), false, 'the device target is never a sensor')

  t.equal(isTargetField(deviceTarget), false, 'the device target prefix never reads as the session target prefix')
  t.equal(isStokerTargetField(sessionTarget), false, 'the session target is never a device target field')
  t.equal(isBlowerField(sessionTarget), false, 'the session target is never a blower flag')
  t.equal(isBlowerField(deviceTarget), false, 'the device target is never a blower flag')
  t.equal(isStokerTargetField(blower), false, 'a blower flag is never a device target series')
  t.equal(isTargetField(blower), false, 'a blower flag is never a session target series')

  t.equal(deviceTarget.slice(STOKER_TARGET_FIELD_PREFIX.length), 'BGE_Temp', 'slicing the device prefix names the sensor it belongs to')
  t.equal(sessionTarget.slice(TARGET_FIELD_PREFIX.length), 'BGE_Temp', 'slicing the session prefix names the same sensor')
  t.equal(blower.slice(BLOWER_FIELD_PREFIX.length), '500000002BEE5C3A', 'slicing the blower prefix names the blower id')

  t.equal(isSensorField('stoker-probe'), true, 'a sensor the device itself calls stoker- is still only a sensor')
  t.equal(isSensorField(`${STOKER_TARGET_FIELD_PREFIX}stoker-probe`), false, 'that sensor still keeps one device target series of its own')
  t.equal(isTargetField(`${TARGET_FIELD_PREFIX}stoker-probe`), true, 'the form field for that sensor is still a session target field')

  t.equal(isLidOpenField(LID_OPEN_FIELD), true, 'the lid flag is its own field')
  t.equal(isSensorField(LID_OPEN_FIELD), false, 'the lid flag is never a sensor')
  t.equal(isBlowerField(LID_OPEN_FIELD), false, 'the lid flag is not a blower flag')
  t.equal(isTargetField(LID_OPEN_FIELD), false, 'the lid flag is not a session target')
  t.equal(isStokerTargetField(LID_OPEN_FIELD), false, 'the lid flag is not a device target')

  t.equal(isLidOpenField(`${LID_OPEN_FIELD}:BGE_Temp`), false, 'the persisted lid row is not a series field')
  t.equal(isSensorField(`${LID_OPEN_FIELD}:BGE_Temp`), true, 'the exact-match guard leaves the row name alone to the config namespace, which never reaches the series namespace')
  t.equal(lidOpenStateKey('BGE_Temp'), `${LID_OPEN_FIELD}:BGE_Temp`, 'the persisted lid row is keyed by the sensor it belongs to')
  t.equal(isSensorField('lid-open-probe'), true, 'a sensor named after the lid field stays a sensor: the lid field is exact')
  t.equal(lidOpenStateKey('BGE_Temp') !== LID_OPEN_FIELD, true, 'the state row and the series field are different names')

  t.equal(LID_OPEN_STATE_PREFIX, `${LID_OPEN_FIELD}:`, 'the state-row prefix is the field plus its colon, so `configRows` bounds exactly the lid rows')
  t.equal(lidOpenSensorFromKey(lidOpenStateKey('BGE_Temp')), 'BGE_Temp', 'a state row key built and read back names the same sensor')
  t.equal(lidAirConfigKey('BGE_Temp'), `${LID_AIR_CONFIG_PREFIX}BGE_Temp`, 'a role key names the sensor only, not a session: the switch says which probe plays where on the box')
  t.equal(lidSensorFromAirKey(lidAirConfigKey('BGE_Temp')), 'BGE_Temp', 'a role row key built and read back names the same sensor')

  t.test('blower mode and sentinel rows are config keys only', (t) => {
    const blowerId = blowerFieldId(blower)

    t.equal(blowerModeConfigKey(blowerId), `${BLOWER_MODE_CONFIG_PREFIX}${blowerId}`, 'the mode row is keyed by the blower id the chart knows the flag by')
    t.equal(blowerModeFromKey(blowerModeConfigKey(blowerId)), blowerId, 'and its key names that blower back')
    t.equal(blowerSentinelConfigKey('BGE_Temp'), `${BLOWER_SENTINEL_CONFIG_PREFIX}BGE_Temp`, 'the sentinel row is keyed by the sensor name only, not the session: it is a fact about the box')
    t.equal(blowerSentinelSensorFromKey(blowerSentinelConfigKey('BGE_Temp')), 'BGE_Temp', 'and its key names that probe back')

    t.equal(blowerModeConfigKey(blowerId) !== blower, true, 'the mode row and the blower flag series never take the same name')
    t.equal(blowerModeConfigKey(blowerId).indexOf(BLOWER_SENTINEL_CONFIG_PREFIX) !== 0, true, 'the mode rows never ride the sentinel scan')
    t.equal(blowerSentinelConfigKey('BGE_Temp').indexOf(BLOWER_MODE_CONFIG_PREFIX) !== 0, true, 'and the sentinel rows never ride the mode scan')
    t.equal(blowerModeConfigKey(blowerId).indexOf(LID_AIR_CONFIG_PREFIX) !== 0, true, 'nor either blower row ride the lid role scan the boot read runs')
    t.equal(blowerModeConfigKey(blowerId).indexOf(TARGET_CONFIG_PREFIX) !== 0, true, 'a blower switch is never a session target row, which is session-scoped')
    t.equal(blowerSentinelConfigKey('BGE_Temp').indexOf(LID_OPEN_STATE_PREFIX) !== 0, true, 'nor a persisted lid state row, which a restart seeds back')

    t.equal(isSensorField(blowerModeConfigKey(blowerId)), false, 'a mode row key never reads as a sensor field, so it can grow no stats or chart row')
    t.equal(blowerFieldId(blowerModeConfigKey(blowerId)) !== blowerId, true, 'and it never names a blower flag series: the flag is `blower-` straight to the id')
    t.equal(isSensorField(blowerSentinelConfigKey('BGE_Temp')), false, 'and a sentinel row key never reads as a sensor either: neither prefix can grow a stats or chart row')
    t.deepEqual(BLOWER_MODES, ['auto', 'on', 'off', 'app'], 'the selectable mode values are one list every surface shares: the form option and the submit whitelist never drift apart')
    t.equal(BLOWER_MODES.indexOf('app') !== -1, true, 'the app-controlled mode is a switch the form may offer and the submit accepts')
    t.equal(BLOWER_MODES.indexOf('manual') === -1, true, 'a value off this list is not a blower switch')

    t.end()
  })

  t.end()
})
