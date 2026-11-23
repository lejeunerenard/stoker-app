import test from 'tape'
import tmpDir from 'test-tmp'
import { Store, toHex } from '../workers/store/index.mjs'
import {
  LID_TRANSIENT_FIELD_PREFIX,
  TARGET_FIELD_PREFIX,
  BLOWER_FIELD_PREFIX,
  targetConfigKey
} from '../field-names.mjs'

// the transient series is written beside a poll that was already recorded at the
// same timestamp, so what matters is that the two land as one line and that the
// 0 polls are kept: a series carrying only the polls a hold was open would draw
// one band across every event after the first
test('store - lid transient series', async (t) => {
  const store = new Store({ path: await tmpDir(t) })

  const session = await store.createSession({ name: 'lid transient' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(targetConfigKey(hex, 'Pit'), 180)

  const stamp = new Date()

  const poll = {
    stoker: {
      sensors: [
        { id: '1', name: 'Pit', tc: 176.5 },
        { id: '2', name: 'Grate', tc: 150 }
      ],
      blowers: [{ id: 'b1', name: 'Firebox', on: 1 }]
    }
  }
  const recorded = await store.recordStoker(poll, stamp)
  t.is(recorded.length, 4, 'two sensors, their target and the blower flag')

  const transient = await store.recordLidTransient(
    [
      { name: 'Pit', transient: 1 },
      { name: 'Grate', transient: 0 }
    ],
    stamp
  )
  t.is(transient.length, 2, 'one point per sensor the poll decided for')
  t.is(transient[0].name, `${LID_TRANSIENT_FIELD_PREFIX}Pit`, 'the transient is its own series field')
  t.is(transient[0].tempCurrent, 1, 'a hold open at the poll records as 1')
  t.is(transient[1].tempCurrent, 0, 'a sensor the poll found steady records as 0')
  t.is(Number(transient[1].timestamp), Number(stamp), 'and it is recorded at the poll it was decided for')

  const points = await store.getSessionDatapoints(session.id)
  t.is(points.filter((p) => p.name.indexOf(LID_TRANSIENT_FIELD_PREFIX) === 0).length, 2, 'both transient points read back')
  t.ok(points.some((p) => {
    return p.name === `${LID_TRANSIENT_FIELD_PREFIX}Pit` && p.tempCurrent === 1
  }), 'the hold open point round-trips')
  t.ok(points.some((p) => {
    return p.name === `${LID_TRANSIENT_FIELD_PREFIX}Grate` && p.tempCurrent === 0
  }), 'a hold closed point is kept rather than skipped, so a band ends where the transient ended')

  const lines = []
  for await (const line of store.exportSession(session.id)) lines.push(line)
  t.is(lines.length, 2, 'header line plus one line, the transient points never start a second one')

  const first = JSON.parse(lines[1])
  t.is(first.lidTransients.Pit, 1, 'the transient exports as its own map')
  t.is(first.lidTransients.Grate, 0, 'and keeps the closed state')
  t.is(first.sensors.Pit, 176.5, 'sensor temps keep their own map')
  t.equal(`${LID_TRANSIENT_FIELD_PREFIX}Pit` in first.sensors, false, 'the transient field does not leak into sensors')
  t.equal(`${LID_TRANSIENT_FIELD_PREFIX}Pit` in first.targets, false, 'the transient field never reaches the targets map')
  t.equal('Pit' in first.blowers, false, 'the transient is not a blower flag either')
  t.equal('b1' in first.lidTransients, false, 'the blower flag stays out of the transient map')
  t.is(first.blowers.b1, 1, 'the blower flag exports as 0/1 keyed by the blower id')

  // nothing decided: no points, and a later poll is not given a stale transient
  const none = await store.recordLidTransient([], new Date(Number(stamp) + 5000))
  t.is(none.length, 0, 'a poll with nothing to record writes no series of its own')
  const after = await store.getSessionDatapoints(session.id)
  t.is(after.filter((p) => p.name.indexOf(LID_TRANSIENT_FIELD_PREFIX) === 0).length, 2, 'and no stale point is carried forward')

  // a point written for another session must not read back for this one
  const other = await store.createSession({ name: 'other transient' })
  const otherHex = toHex(other.id.key)
  await store.set('currentSession', otherHex)
  await store.recordLidTransient([{ name: 'Pit', transient: 1 }], new Date(Number(stamp) + 9000))
  const otherPoints = await store.getSessionDatapoints(other.id)
  t.is(otherPoints.filter((p) => p.name.indexOf(LID_TRANSIENT_FIELD_PREFIX) === 0).length, 1, 'the other session has its own transient point')
  t.is(otherPoints.filter((p) => p.name.indexOf(BLOWER_FIELD_PREFIX) === 0).length, 0, 'and no blower flag of its own')
  const own = await store.getSessionDatapoints(session.id)
  t.is(own.filter((p) => p.name.indexOf(LID_TRANSIENT_FIELD_PREFIX) === 0).length, 2, 'this session still reads only its own')

  const otherLines = []
  for await (const line of store.exportSession(other.id)) otherLines.push(line)
  const otherLine = JSON.parse(otherLines[1])
  t.is(otherLine.lidTransients.Pit, 1, 'the other session exports its transient')
  t.equal('Pit' in otherLine.sensors, false, 'a transient never exports as a sensor temp')

  await store.db.close()
})
