import test from 'tape'
import {
  BLOWER_FIELD_PREFIX,
  TARGET_FIELD_PREFIX,
  STOKER_TARGET_FIELD_PREFIX,
  isBlowerField,
  isTargetField,
  isStokerTargetField,
  isSensorField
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

  t.end()
})
