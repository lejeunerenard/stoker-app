import test from 'tape'
import {
  BLOWER_FIELD_PREFIX,
  TARGET_FIELD_PREFIX,
  STOKER_TARGET_FIELD_PREFIX,
  LID_OPEN_FIELD,
  LID_OPEN_STATE_PREFIX,
  LID_AIR_CONFIG_PREFIX,
  isBlowerField,
  isTargetField,
  isStokerTargetField,
  isSensorField,
  isLidOpenField,
  lidOpenStateKey,
  lidOpenSensorFromKey,
  lidAirConfigKey,
  lidSensorFromAirKey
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

  t.end()
})
