import test from 'tape'
import tmpDir from 'test-tmp'
import { Store, toHex } from '../workers/store/index.mjs'
import {
  targetConfigKey,
  controlConfigKey,
  sentinelConfigKey,
  TARGET_FIELD_PREFIX,
  CONTROL_FIELD_PREFIX
} from '../field-names.mjs'
import StokerII from 'mock-rocks-bbq-stokerii'

// poll objects come from the mock stoker's own `config()`, so what is recorded
// here is shaped exactly like a device report. a sensor renamed mid-cook
// splitting its series is pre-existing behavior every series already has, so it
// is not asserted here
//
// every poll a fixture records carries its own instant: the ledger keys a point by
// series and timestamp, so two polls that read the same millisecond are one point,
// and the one-point-per-poll assertions below would pass or fail on luck rather
// than on the series
const clock = () => {
  stamp += 5000

  return stamp
}
let stamp = 0

test('store - app target series', async (t) => {
  const store = new Store({ path: await tmpDir(t) })

  const stoker = new StokerII([
    {
      id: '5D000012BCE31030',
      name: 'BGE_Temp',
      target: 225.25,
      alarm: 0,
      high: 250,
      low: 32,
      blower: '500000002BEE5C3A',
      current: {
        type: 'fixed',
        value: 210
      }
    },
    {
      id: '5111111111111111',
      name: 'Ambient',
      current: {
        type: 'fixed',
        value: 40
      }
    }
  ], [
    {
      id: '500000002BEE5C3A',
      name: 'Firebox'
    }
  ])

  const poll = stoker.config()
  t.is(poll.stoker.sensors[1].ta === undefined, true, 'probe without a target reports none')

  const session = await store.createSession({ name: 'target test' })
  const sessionHex = toHex(session.id.key)
  await store.set('currentSession', sessionHex)

  await store.seedTargets(poll)
  t.is(await store.get(targetConfigKey(sessionHex, 'BGE_Temp')), 225.25, 'device target seeded once')
  t.is(await store.get(targetConfigKey(sessionHex, 'Ambient')), null, 'probe without a target is not seeded')
  t.is(await store.get(controlConfigKey(sessionHex, 'BGE_Temp')), null, 'control mode is unset until the form sets it')

  const first = await store.recordStoker(poll, clock())
  t.is(first.length, 4, 'two sensors, one target, one blower flag')
  t.is(first[1].name, `${TARGET_FIELD_PREFIX}BGE_Temp`, 'target recorded as its own series field')
  t.is(first[1].tempCurrent, 225.25, 'target recorded unscaled for display')

  await store.set(targetConfigKey(sessionHex, 'BGE_Temp'), 250)
  const second = await store.recordStoker(stoker.config(), clock())
  t.is(second[1].tempCurrent, 250, 'edited target is what the next poll records')

  const points = await store.getSessionDatapoints(session.id)
  t.is(points.filter((point) => point.name === `${TARGET_FIELD_PREFIX}BGE_Temp`).length, 2, 'target series carries one point per poll')
  t.is(points.filter((point) => point.name === `${TARGET_FIELD_PREFIX}BGE_Temp`)[1].tempCurrent, 250, 'x10 scaling round-trips on the target series')

  // a seed queued after a queued user target must not walk over it
  const raced = await store.createSession({ name: 'raced session' })
  const racedHex = toHex(raced.id.key)
  await store.set('currentSession', racedHex)
  const [, racedSeed, racedPoll] = await Promise.all([
    store.set(targetConfigKey(racedHex, 'BGE_Temp'), 175),
    store.seedTargets(stoker.config()),
    store.recordStoker(stoker.config(), clock())
  ])
  t.is(racedSeed, 0, 'the seed wrote nothing: the queued user target got there first')
  t.is(racedPoll[1].tempCurrent, 175, 'the queued user target is what that poll records')

  // a seed queued ahead of the poll that records it must still be visible to it
  const seeded = await store.createSession({ name: 'seeded session' })
  const seededHex = toHex(seeded.id.key)
  await store.set('currentSession', seededHex)
  const [seededCount, seededPoll] = await Promise.all([
    store.seedTargets(stoker.config()),
    store.recordStoker(stoker.config(), clock())
  ])
  t.is(seededCount, 1, 'the seed lands when nothing queued ahead of it')
  t.is(seededPoll.length, 4, 'that same poll already carries the target')

  // `set` hands its watchers the value from before the write committed, which is
  // what the `stokerIP` watcher in workers/main.mjs compares
  const watched = []
  store.onDidChange('watched-target', (value, previous) => watched.push(previous))
  await store.set('watched-target', 'a')
  await store.set('watched-target', 'b')
  t.is(watched.length, 2, 'both writes notified the watcher')
  t.is(watched[0], null, 'the first write had no pre-commit value')
  t.is(watched[1], 'a', 'the second write saw the first write value, not the entry row')

  await store.set('currentSession', '')
  t.is(await store.seedTargets(stoker.config()), 0, 'no session seeds no target')
  const idle = await store.recordStoker(stoker.config(), clock())
  t.is(idle.filter((point) => point.name.indexOf(TARGET_FIELD_PREFIX) === 0).length, 0, 'idle poll records no target')

  const lines = []
  for await (const line of store.exportSession(session.id)) lines.push(line)
  t.is(lines.length, 3, 'header line plus one line per poll timestamp')

  const firstLine = JSON.parse(lines[1])
  t.is(firstLine.targets.BGE_Temp, 225.3, 'fractional target lands on the tenths the timeseries can hold')
  t.equal('Ambient' in firstLine.targets, false, 'a probe with no target has no target entry')
  t.equal(firstLine.sensors.BGE_Temp, 210, 'sensor temps keep their own map')
  t.equal(`${TARGET_FIELD_PREFIX}BGE_Temp` in firstLine.sensors, false, 'target field does not leak into sensors')
  t.equal(`${CONTROL_FIELD_PREFIX}BGE_Temp` in firstLine.sensors, false, 'control mode never reaches the ledger')
  t.equal('targets' in firstLine.blowers, false, 'targets do not leak into blowers')

  const secondLine = JSON.parse(lines[2])
  t.is(secondLine.targets.BGE_Temp, 250, 'the edited target exports on its own line')
  t.is(secondLine.blowers['500000002BEE5C3A'], 1, 'the app target never reaches the device, its own target still runs the blower')

  const racedLines = []
  for await (const line of store.exportSession(raced.id)) racedLines.push(line)
  t.is(racedLines.length, 2, 'raced session exports its own header plus one line')
  t.is(JSON.parse(racedLines[1]).targets.BGE_Temp, 175, 'the raced session keeps its own target')

  const seededLines = []
  for await (const line of store.exportSession(seeded.id)) seededLines.push(line)
  t.is(JSON.parse(seededLines[1]).targets.BGE_Temp, 225.3, 'seeded session exports the device target it seeded')

  // a probe the app is driving reports the sentinel as its target: that is the
  // control channel, so a new session cannot seed a target from it, and the
  // sentinel row says so just as much after a worker restart
  await store.set(sentinelConfigKey('BGE_Temp'), 225.25)
  const steered = await store.createSession({ name: 'steered session' })
  const steeredHex = toHex(steered.id.key)
  await store.set('currentSession', steeredHex)
  t.is(await store.seedTargets(stoker.config()), 0, 'a steered probe seeds no target')
  t.is(await store.get(targetConfigKey(steeredHex, 'BGE_Temp')), null, 'the new session has no target until the form sets one')

  await store.db.close()
})
