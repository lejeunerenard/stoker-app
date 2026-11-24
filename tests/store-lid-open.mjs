import test from 'tape'
import tmpDir from 'test-tmp'
import { Store, toHex } from '../workers/store/index.mjs'
import { LidDetect } from '../workers/lid-detect.mjs'
import { LID_OPEN_FIELD, LID_MODE_CONFIG_KEY, lidOpenStateKey } from '../field-names.mjs'
import StokerII from 'mock-rocks-bbq-stokerii'

const AIR = 'BGE_Temp'
const FOOD = 'Meat_Probe'

// the polls are the mock stoker's own `config()` with the reported temps
// replaced by the script: the shape stays exactly a device report while the
// air probe walks through the rule. every poll keeps its own millisecond: the
// ledger keys a point by series and timestamp, so a script whose polls share
// one instant is one point whatever the series holds
const stoker = new StokerII([
  {
    id: '5D000012BCE31030',
    name: AIR,
    target: 225,
    blower: '500000002BEE5C3A',
    current: {
      type: 'fixed',
      value: 180
    }
  },
  {
    id: '5111111111111111',
    name: FOOD,
    current: {
      type: 'fixed',
      value: 165
    }
  }
], [
  {
    id: '500000002BEE5C3A',
    name: 'Firebox'
  }
])

function poll (air, food) {
  const report = stoker.config()
  for (const sensor of report.stoker.sensors) {
    if (sensor.name === AIR) sensor.tc = air
    if (sensor.name === FOOD) sensor.tc = food
  }

  return report
}

let stamp = 0

const step = (ms) => {
  stamp += ms

  return stamp
}

// 30s apart: the air plunges one step at poll 3, and the box stalls into the
// plateau at poll 6, which ends the run on that very poll: polls 3-6 inclusive
// are the open run
const script = [
  [180, 165],
  [180, 165],
  [180, 165],
  [120, 165],
  [118, 165],
  [116, 165],
  [116, 165],
  [116, 165],
  [116, 165]
]
const openFlags = [0, 0, 0, 1, 1, 1, 1, 0, 0]

test('store - lid-open point on the same flush as the poll', async (t) => {
  const store = new Store({ path: await tmpDir(t) })

  const session = await store.createSession({ name: 'lid open' })
  await store.set('currentSession', toHex(session.id.key))

  const detect = new LidDetect()
  const stamps = []

  for (let i = 0; i < script.length; i++) {
    const at = step(30000)
    stamps.push(at)
    const report = poll(script[i][0], script[i][1])
    const lid = detect.observe(report, at)
    const recorded = await store.recordStoker(report, at, lid.open)

    if (i === 3) {
      t.ok(recorded.some((point) => point.name === LID_OPEN_FIELD), "the open poll's own flush carries the lid point")
    }

    if (i === 0) {
      t.ok(recorded.some((point) => point.name === LID_OPEN_FIELD), 'a poll that claims closed carries it too: the series exists while the box is closed')
    }
  }

  const points = await store.getSessionDatapoints(session.id)
  const lidPoints = points.filter((point) => point.name === LID_OPEN_FIELD)
  lidPoints.sort((left, right) => Number(left.timestamp) - Number(right.timestamp))

  t.is(lidPoints.length, script.length, 'one lid point per poll, never one per event')
  t.deepEqual(
    lidPoints.map((point) => point.tempCurrent),
    openFlags,
    'the 0/1 series holds the run the detector claimed, the arm poll and the poll it closed on both open'
  )
  t.deepEqual(
    lidPoints.map((point) => Number(point.timestamp)),
    stamps,
    'every lid point carries the poll it was recorded with'
  )

  const lines = []
  for await (const line of store.exportSession(session.id)) lines.push(line)
  t.is(lines.length, script.length + 1, 'header line plus one line per poll')
  t.is(JSON.parse(lines[1]).lidOpen, 0, 'a closed poll exports its 0')
  t.is(JSON.parse(lines[4]).lidOpen, 1, 'the run exports on its own key')
  t.is(JSON.parse(lines[lines.length - 1]).lidOpen, 0, 'the export keeps the closed tail, not just the run')
  const exportFirst = JSON.parse(lines[1])
  t.equal('lid-open' in exportFirst.sensors, false, 'the lid field does not leak into the sensor map')
  t.equal('lid-open' in exportFirst.blowers, false, 'nor into the blower flags')
  t.equal('lid-open' in exportFirst.targets, false, 'nor into the targets')

  await store.db.close()
})

test('store - a poll the detector made no claim on records nothing', async (t) => {
  const store = new Store({ path: await tmpDir(t) })

  const session = await store.createSession({ name: 'lid off' })
  await store.set('currentSession', toHex(session.id.key))

  const detect = new LidDetect()
  detect.setMode('off')

  for (let i = 0; i < script.length; i++) {
    const at = step(30000)
    const report = poll(script[i][0], script[i][1])
    const lid = detect.observe(report, at)
    const recorded = await store.recordStoker(report, at, lid.open)

    if (i === 3) {
      t.is(
        recorded.some((point) => point.name === LID_OPEN_FIELD),
        false,
        'the plunge the switch suppressed records no lid point: an absent series is not a closed one'
      )
    }
  }

  const points = await store.getSessionDatapoints(session.id)
  t.is(points.filter((point) => point.name === LID_OPEN_FIELD).length, 0, 'a session with detection off holds no lid points at all')

  const lines = []
  for await (const line of store.exportSession(session.id)) lines.push(line)
  t.is(JSON.parse(lines[1]).lidOpen, null, 'its export keeps the lid key empty rather than inventing a 0')

  await store.db.close()
})

test('store - the persisted row survives a worker restart', async (t) => {
  const store = new Store({ path: await tmpDir(t) })

  const session = await store.createSession({ name: 'lid restart' })
  await store.set('currentSession', toHex(session.id.key))

  const detect = new LidDetect()
  const key = lidOpenStateKey(AIR)

  const stamps = []
  let last = null

  for (let i = 0; i < 6; i++) {
    const at = step(5000)
    stamps.push(at)
    last = detect.observe(poll(script[i][0], script[i][1]), at)
    await store.persistLidState(last.perProbe, last.open, at)
  }

  t.is(last.open, 1, 'the run is still open when the worker dies mid-cook')

  const row = await store.configGet(key)
  t.deepEqual(
    row.value,
    { armedAt: stamps[3], since: stamps[5] },
    'the row holds the instant the event armed and the last open poll, both wall clock'
  )

  t.is(await store.configGet(lidOpenStateKey(FOOD)), null, 'the food gate keeps no row of its own')

  const rows = await store.configRows(`${LID_OPEN_FIELD}:`)
  t.deepEqual(
    rows.map((entry) => entry.key),
    [key],
    'the restarted worker can find its rows without knowing the sensor names'
  )

  const repeated = await store.persistLidState(last.perProbe, last.open, stamps[5])
  t.is(repeated.length, 0, 'the same row content writes nothing: a poll-per-poll persist does not churn the row')

  const revived = new LidDetect()
  revived.seed(AIR, row.value)
  const resumed = revived.observe(poll(116, 165), step(5000))
  t.is(resumed.open, 1, 'a restarted detector resumes the event from its persisted row')
  t.is(resumed.perProbe.filter((probe) => probe.name === AIR).length, 1, 'and the resumed claim belongs to the air probe')
  t.is(
    resumed.perProbe.find((probe) => probe.name === AIR).armedAt,
    stamps[3],
    'from the instant the event armed, not from the first poll after the restart'
  )

  const fresh = new LidDetect()
  const unseeded = fresh.observe(poll(116, 165), step(5000))
  t.is(unseeded.open, 0, 'a detector that never seeded stays down: a cleared row cannot resurrect a run')

  await store.db.close()
})

test('store - the cleared row round-trips as cleared', async (t) => {
  const store = new Store({ path: await tmpDir(t) })

  const session = await store.createSession({ name: 'lid clear' })
  await store.set('currentSession', toHex(session.id.key))

  const detect = new LidDetect()
  const key = lidOpenStateKey(AIR)

  for (let i = 0; i < script.length; i++) {
    const at = step(30000)
    const report = poll(script[i][0], script[i][1])
    const lid = detect.observe(report, at)
    await store.recordStoker(report, at, lid.open)
    await store.persistLidState(lid.perProbe, lid.open, at)
  }

  t.is(await store.get(key), null, 'the run that closed leaves the row cleared, not armed')

  const revived = new LidDetect()
  revived.seed(AIR, (await store.configGet(key)).value)
  const resumed = revived.observe(poll(script[7][0], script[7][1]), step(30000))
  t.is(resumed.open, 0, 'a seed handed a cleared row stays down: the off-switch survives the restart')

  await store.set(LID_MODE_CONFIG_KEY, 'off')
  await store.set('lid-air:Fake_Sensor', 'air')
  const rows = await store.configRows(`${LID_OPEN_FIELD}:`)
  t.deepEqual(rows.map((entry) => entry.key), [key], 'neighbouring config rows never ride into the prefix scan')
  t.is(rows[0].value, null, 'the scan still carries the cleared row: the boot loop has to skip it')

  await store.db.close()
})

test('store - the lid series belongs to its session', async (t) => {
  const store = new Store({ path: await tmpDir(t) })

  const first = await store.createSession({ name: 'first lid' })
  await store.set('currentSession', toHex(first.id.key))

  const detect = new LidDetect()

  const atClosed = step(30000)
  const closedPoll = poll(180, 165)
  const closed = detect.observe(closedPoll, atClosed)
  await store.recordStoker(closedPoll, atClosed, closed.open)

  const second = await store.createSession({ name: 'second lid' })
  await store.set('currentSession', toHex(second.id.key))

  const atSteady = step(30000)
  const steadyPoll = poll(180, 165)
  const steady = detect.observe(steadyPoll, atSteady)
  await store.recordStoker(steadyPoll, atSteady, steady.open)

  const atPlunge = step(30000)
  const plungePoll = poll(120, 165)
  const plunge = detect.observe(plungePoll, atPlunge)
  await store.recordStoker(plungePoll, atPlunge, plunge.open)

  const firstPoints = await store.getSessionDatapoints(first.id)
  t.is(firstPoints.filter((point) => point.name === LID_OPEN_FIELD).length, 1, 'the first session holds only its own lid point')

  const secondPoints = await store.getSessionDatapoints(second.id)
  const secondFlags = secondPoints.filter((point) => point.name === LID_OPEN_FIELD)
  secondFlags.sort((left, right) => Number(left.timestamp) - Number(right.timestamp))
  t.deepEqual(secondFlags.map((point) => point.tempCurrent), [0, 1], 'the plunge arms on the second session only')
  t.deepEqual(secondFlags.map((point) => Number(point.timestamp)), [atSteady, atPlunge], "and its points carry only that session's polls")

  await store.db.close()
})
