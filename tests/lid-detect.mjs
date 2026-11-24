import test from 'tape'
import fs from 'node:fs'
import {
  ARM_STEP_DEG,
  MAX_OPEN_MS,
  REF_DROP_DEG,
  RECOVER_STEP_DEG,
  STABLE_MS,
  WINDOW_DEG,
  WINDOW_MS,
  LID_REF_NONE,
  LidDetect
} from '../workers/lid-detect.mjs'

const AIR = 'BGE_Temp'
const FOOD = 'Meat_Probe'
const BLOWER = '500000002BEE5C3A'

// the committed fixture, generated once from the gitignored capture by
// `bin/lid-events-fixture.mjs`: the two lid events (capture polls 236-275) and
// the slow decay region (capture polls 365-405), each record carrying its own
// clock instant. Replaying the full capture stays a local opt-in because that
// file is gitignored, so it is printed as a note and never asserted
function fixture () {
  const path = 'tests/fixtures/lid-events.jsonl'
  const lines = fs.readFileSync(path, 'utf8').split('\n')
  const polls = []

  for (const line of lines) {
    if (!line) continue

    const record = JSON.parse(line)
    polls.push({
      poll: { stoker: record.stoker },
      stamp: new Date(record.timestamp)
    })
  }

  return polls
}

const polls = fixture()

// the fixture holds two capture regions, each with its own capture timestamps:
// the seam between them is the one gap of more than ten minutes
function decayAt () {
  for (let i = 1; i < polls.length; i++) {
    if (Number(polls[i].stamp) - Number(polls[i - 1].stamp) > 10 * 60 * 1000) return i
  }

  return polls.length
}

const DECAY_AT = decayAt()

function airOf (index) {
  const sensors = polls[index].poll.stoker.sensors
  for (const sensor of sensors) {
    if (sensor.name === AIR) return sensor.tc
  }

  return null
}

function foodOf (index) {
  const sensors = polls[index].poll.stoker.sensors
  for (const sensor of sensors) {
    if (sensor.name === FOOD) return sensor.tc
  }

  return null
}

function openRuns (detected) {
  const runs = []
  let run = null

  detected.forEach((open, index) => {
    if (open === 1) {
      if (run === null) run = { start: index, end: index }
      run.end = index
    } else if (run !== null) {
      runs.push(run)
      run = null
    }
  })

  if (run !== null) runs.push(run)

  return runs
}

function replay (records) {
  const detect = new LidDetect()
  const opens = []

  for (const record of records) opens.push(detect.observe(record.poll, record.stamp).open)

  return opens
}

test('lid detection - the capture fixture runs', async (t) => {
  const opens = replay(polls)
  const runs = openRuns(opens)

  t.is(runs.length, 2, 'the fixture yields two open runs')
  t.is(opens.filter((open) => open === 1).length, 24, '24 of the polls are open')

  t.is(runs[0].start, 7, 'the first run arms on the poll the plunge is reported on')
  t.is(runs[0].end, 14, 'the first run ends at the poll the box stops falling and rising')
  t.is(runs[1].start, 17, 'the second run arms on the poll the plunge is reported on')
  t.is(runs[1].end, 32, 'the second run ends on the poll the recovery stalls')

  t.is(polls[runs[0].start].stamp.toISOString(), '2025-11-27T18:57:25.000Z', 'first run starts 18:57:25')
  t.is(polls[runs[0].end].stamp.toISOString(), '2025-11-27T19:00:57.000Z', 'first run ends 19:00:57')
  t.is(polls[runs[1].start].stamp.toISOString(), '2025-11-27T19:02:27.000Z', 'second run starts 19:02:27')
  t.is(polls[runs[1].end].stamp.toISOString(), '2025-11-27T19:10:00.000Z', 'second run ends 19:10:00')

  t.ok(runs.every((run) => run.end < DECAY_AT), 'the slow decay region holds no open run')
  t.ok(opens.slice(DECAY_AT).every((open) => open !== 1), 'the slow decay region never reports open')

  console.log('note: `2025-thanksgiving.jsonl` is gitignored, so replaying the whole capture stays an opt-in local run')

  t.end()
})

test('lid detection - the arm poll is the plunge poll', async (t) => {
  const detect = new LidDetect()
  const arms = []

  polls.forEach((record, index) => {
    const report = detect.observe(record.poll, record.stamp)
    for (const probe of report.perProbe) {
      if (probe.reason === 'plunge' || probe.reason === 'window') arms.push({ index, probe })
    }
  })

  t.is(arms.length, 2, 'the fixture arms twice')
  t.is(arms[0].index, 7, 'the first run arms on the poll its plunge is reported on')
  t.is(arms[1].index, 17, 'the second run arms on the poll its plunge is reported on')
  t.is(arms[0].probe.name, AIR, 'the arm belongs to the air probe')
  t.ok(arms[0].probe.step <= -ARM_STEP_DEG, 'the arm poll carries the plunge step itself')
  t.is(arms[0].probe.armedAt, Number(polls[7].stamp), 'the run is armed at that poll, never the next one')
  t.is(arms[1].probe.armedAt, Number(polls[17].stamp), 'the second run is armed at its own plunge poll')

  t.end()
})

test('lid detection - a wobble inside an open run keeps it open', async (t) => {
  const detect = new LidDetect()
  const seen = []

  polls.forEach((record, index) => {
    const report = detect.observe(record.poll, record.stamp)
    const air = report.perProbe.find((probe) => probe.name === AIR)

    seen.push({
      open: report.open,
      reason: air === undefined ? null : air.reason,
      step: air === undefined ? null : air.step
    })
  })

  t.ok(Math.abs(seen[9].step - 14.6) < 0.05, 'the +14.6 wobble is a rise, not a fall')
  t.ok(Math.abs(seen[10].step + 22.3) < 0.05, 'the wobble then falls again')
  t.ok(seen[9].open === 1, 'the rise does not close the run')
  t.ok(seen[10].open === 1, 'the fall inside the run does not close it either')
  t.ok(seen.slice(7, 15).every((entry) => entry.open === 1), 'the run holds every poll between its arm and its close')
  t.ok(seen.slice(8, 11).every((entry) => entry.reason !== 'plateau' && entry.reason !== 'cap'), 'no wobble poll reads as the close')

  t.end()
})

function handPoll (air, food) {
  return {
    stoker: {
      sensors: [
        { name: AIR, blower: BLOWER, tc: air },
        { name: FOOD, blower: null, tc: food }
      ],
      blowers: [{ id: BLOWER, name: AIR, on: 0 }]
    }
  }
}

test('lid detection - the food probe is a gate, never a signal', async (t) => {
  const detect = new LidDetect()
  const base = new Date('2026-01-01T00:00:00Z')
  const flatAir = [180, 180, 180.2, 180.1, 179.8, 180.3, 180, 179.9, 180.1, 180, 180, 180]
  const food = [165, 165.2, 165.1, 165.3, 165.2, 160.5, 155.8, 151.1, 150.9, 150.7, 150.6, 150.5]
  const opens = []
  const foods = []

  flatAir.forEach((air, index) => {
    const report = detect.observe(handPoll(air, food[index]), new Date(Number(base) + index * 30 * 1000))
    opens.push(report.open)
    foods.push(report.perProbe.find((probe) => probe.name === FOOD))
  })

  t.is(opens.filter((open) => open === 1).length, 0, 'a food plunge under flat air arms nothing')
  t.ok(foods.every((probe) => probe.armed === 0), 'the food probe is never armed')
  t.ok(foods.every((probe) => probe.role === 'food'), 'the probe reporting no blower of its own is the reference')
  t.ok(opens.every((open) => open === 0), 'flat air under a falling food probe still claims a closed box')

  t.end()
})

test('lid detection - the capture food drop arms nothing on its own', async (t) => {
  const detect = new LidDetect()
  const reports = []

  polls.forEach((record) => reports.push(detect.observe(record.poll, record.stamp)))

  const drop = reports[24].perProbe.find((probe) => probe.name === FOOD)
  t.ok(Math.abs(drop.step + 4.7) < 0.05, 'the food drop at 19:05:58 is the step it reports')
  t.is(drop.armed, 0, 'that drop never arms the food probe')
  t.is(drop.role, 'food', 'it is carried as the reference role')

  const air = reports[24].perProbe.find((probe) => probe.name === AIR)
  t.is(air.armed, 1, 'the open flag at that poll belongs to the air track that armed two minutes earlier')
  t.is(reports[24].open, 1, 'the session-wide flag stays open across the food drop')

  t.end()
})

test('lid detection - the slow decay never arms', async (t) => {
  const decay = polls.slice(DECAY_AT)
  const detect = new LidDetect()
  const opens = []

  for (const record of decay) opens.push(detect.observe(record.poll, record.stamp).open)

  t.is(opens.length, decay.length, 'the decay region is replayed on its own')
  t.ok(opens.every((open) => open === 0), 'the 15-minute decay reports a closed box at every poll')
  t.is(opens.filter((open) => open === 1).length, 0, 'nothing in the decay region arms')

  t.end()
})

const plunge = [
  180, 180.4, 179.6, 180.2, 180.1, 179.8, 180.3, 180.5,
  100, 112, 124, 136, 148, 160, 172, 184, 196, 196, 196, 196, 196, 196, 196, 196,
  196, 196, 196, 196, 196, 196, 196, 196, 196, 196, 196, 196, 196
]
const PLUNGE_AT = 8

test('lid detection - cadence invariance', async (t) => {
  const runs = []
  const counts = []

  for (const gap of [5 * 1000, 30 * 1000, 72 * 1000]) {
    const detect = new LidDetect()
    const base = new Date('2026-01-01T00:00:00Z')
    const opens = []

    plunge.forEach((air, index) => {
      const report = detect.observe(handPoll(air, 165), new Date(Number(base) + index * gap))
      opens.push(report.open)
    })

    const found = openRuns(opens)
    runs.push(found)
    counts.push(opens.filter((open) => open === 1).length)

    t.is(opens.filter((open) => open === null).length, 0, 'a reference that exists never answers null')
    t.is(found.length, 1, 'the event reads as one open run at this cadence')
    t.is(found[0].start, PLUNGE_AT, 'the run arms on the plunge poll whatever the cadence is')
    t.is(opens[opens.length - 1], 0, 'the run closes before the script ends at every cadence')
  }

  t.is(runs[0].length, runs[1].length, 'no cadence invents a second run')
  t.is(runs[1].length, runs[2].length, 'no cadence misses the run either')
  t.ok(counts[0] > counts[1], 'a finer cadence holds the run open longer: the end is elapsed time')
  t.ok(counts[1] > counts[2], 'a coarser cadence closes it sooner: the end is elapsed time')

  t.end()
})

test('lid detection - one reading nets nothing and ends nothing', async (t) => {
  const detect = new LidDetect()
  const base = new Date('2026-01-01T00:00:00Z')

  const first = detect.observe(handPoll(120, 165), base)
  t.is(first.open, 0, 'a first reading alone cannot arm')
  t.is(first.perProbe.find((probe) => probe.name === AIR).net, null, 'with one reading there is no net')
  t.is(first.perProbe.find((probe) => probe.name === AIR).step, null, 'and no step')

  const armed = detect.observe(handPoll(90, 165), new Date(Number(base) + 30 * 1000))
  t.is(armed.open, 1, 'the plunge on the next poll arms the run')
  t.is(armed.perProbe.find((probe) => probe.name === AIR).reason, 'plunge', 'the single-step test arms it')

  const stalled = detect.observe(handPoll(89, 165), new Date(Number(base) + 180 * 1000))
  t.is(stalled.open, 1, 'a stall past the window neither claims nor ends the run')
  t.is(stalled.perProbe.find((probe) => probe.name === AIR).net, null, 'the reading inside the window has nothing to net against')

  const measured = detect.observe(handPoll(89, 165), new Date(Number(base) + 210 * 1000))
  t.is(measured.perProbe.find((probe) => probe.name === AIR).net, 0, 'two readings inside the window finally net')
  t.is(measured.perProbe.find((probe) => probe.name === AIR).reason, 'plateau', 'the level box then closes the run')
  t.is(measured.open, 1, 'the closing poll is still reported open')

  const closed = detect.observe(handPoll(89, 165), new Date(Number(base) + 240 * 1000))
  t.is(closed.open, 0, 'the poll after the close reports a closed box')
  t.is(closed.perProbe.find((probe) => probe.name === AIR).reason, null, 'and nothing to say about it')

  t.end()
})

test('lid detection - no reference means no claim', async (t) => {
  const detect = new LidDetect()
  const base = new Date('2026-01-01T00:00:00Z')
  const only = {
    stoker: {
      sensors: [
        { name: AIR, blower: BLOWER, tc: 200 },
        { name: 'SecondAir', blower: BLOWER, tc: 150 }
      ],
      blowers: [{ id: BLOWER, name: AIR, on: 1 }]
    }
  }

  const report = detect.observe(only, base)
  t.is(report.noReference, true, 'a grill reporting only blower-assigned probes has no reference')
  t.is(report.open, null, 'so the poll carries no claim')
  t.is(report.perProbe.length, 2, 'both probes are still reported, with their roles')
  t.ok(report.perProbe.every((probe) => probe.role === 'air'), 'both of them read as air')
  t.ok(report.perProbe.every((probe) => probe.armed === 0), 'neither of them is armed')

  const plunging = detect.observe({
    stoker: {
      sensors: [
        { name: AIR, blower: BLOWER, tc: 120 },
        { name: 'SecondAir', blower: BLOWER, tc: 90 }
      ],
      blowers: []
    }
  }, new Date(Number(base) + 30 * 1000))
  t.is(plunging.open, null, 'a plunge with no reference still claims nothing')
  t.ok(plunging.perProbe.every((probe) => probe.reason === 'no-reference'), 'and says why')

  const overridden = new LidDetect()
  overridden.setReference(FOOD)
  const claim = overridden.observe(only, base)
  t.is(claim.noReference, true, 'a reference the grill is not reporting leaves no gate')
  t.is(claim.open, null, 'and with no gate there is no claim')

  t.end()
})

test('lid detection - the decay region never reaches the window test', async (t) => {
  const nets = []
  let worst = 0

  for (let i = DECAY_AT + 1; i < polls.length; i++) {
    const from = Number(polls[i].stamp) - Number(polls[i - 3].stamp)
    if (from > WINDOW_MS || from <= 0) continue

    const windowNet = airOf(i) - airOf(i - 3)
    nets.push(windowNet)
    if (windowNet < worst) worst = windowNet
  }

  t.ok(nets.length > 0, 'the decay region is dense enough to net over the window')
  t.ok(worst > -WINDOW_DEG, 'its steepest 90s net stays inside the arm threshold')
  t.ok(foodOf(DECAY_AT) !== null, 'the decay region keeps its food reference')
  t.ok(STABLE_MS <= WINDOW_MS, 'the recovery window is read off history kept to the arm window')

  t.end()
})

test('lid detection - a session-wide flag is any armed air track', async (t) => {
  const detect = new LidDetect()
  const base = new Date('2026-01-01T00:00:00Z')
  const twin = (first, second) => {
    return {
      stoker: {
        sensors: [
          { name: AIR, blower: BLOWER, tc: first },
          { name: 'Other_Air', blower: BLOWER, tc: second },
          { name: FOOD, blower: null, tc: 165 }
        ],
        blowers: [{ id: BLOWER, name: AIR, on: 1 }]
      }
    }
  }

  detect.observe(twin(180, 180), base)
  const report = detect.observe(twin(120, 179.5), new Date(Number(base) + 30 * 1000))
  const rows = report.perProbe
  const air = rows.find((probe) => probe.name === AIR)
  const other = rows.find((probe) => probe.name === 'Other_Air')

  t.is(air.armed, 1, 'the plunging probe arms its own track')
  t.is(other.armed, 0, 'the steady probe keeps its own unarmed track')
  t.is(report.open, 1, 'the session-wide flag is up because one track is armed')
  t.is(air.armedAt, Number(base) + 30 * 1000, 'the armed track carries its own arm instant')
  t.is(other.armedAt, null, 'the unarmed track carries none')

  t.end()
})

test('lid detection - a restarted worker resumes an open event', async (t) => {
  const base = new Date('2026-01-01T00:00:00Z')
  const armedAt = Number(base) + 30 * 1000
  const since = Number(base) + 60 * 1000

  const detect = new LidDetect()
  detect.seed(AIR, { armedAt: armedAt, since: since })

  const first = detect.observe(handPoll(118, 165), new Date(Number(base) + 90 * 1000))
  t.is(first.open, 1, 'the persisted row keeps the line up after a restart')
  t.is(first.perProbe.find((probe) => probe.name === AIR).armedAt, armedAt, 'from the instant the event armed, not from this poll')
  t.is(first.perProbe.find((probe) => probe.name === AIR).reason, null, 'the resumed track claims nothing on its own')

  const stalled = detect.observe(handPoll(117, 165), new Date(Number(base) + 240 * 1000))
  t.is(stalled.open, 1, 'a restart plus a stall past the window still ends nothing')
  t.is(stalled.perProbe.find((probe) => probe.name === AIR).net, null, 'there is one reading in the window, so no net')

  const cleared = new LidDetect()
  cleared.seed(AIR, { armedAt: null, since: null })
  t.is(cleared.tracks.size, 0, 'a cleared row seeds no track')
  const closed = cleared.observe(handPoll(118, 165), base)
  t.is(closed.open, 0, 'so the restarted line stays down')

  t.end()
})

test('lid detection - MAX_OPEN_MS caps a run that never stalls', async (t) => {
  const detect = new LidDetect()
  const base = new Date('2026-01-01T00:00:00Z')
  const gap = 30 * 1000
  const capAt = MAX_OPEN_MS / gap + 2
  const reasons = []
  const opens = []

  for (let i = 0; i <= capAt + 1; i++) {
    const air = i === 0 ? 180 : 110 - (i - 1) * 4
    const report = detect.observe(handPoll(air, 165), new Date(Number(base) + i * gap))
    opens.push(report.open)
    reasons.push(report.perProbe.find((probe) => probe.name === AIR).reason)
  }

  t.is(reasons[1], 'plunge', 'the run arms on the plunge')
  t.ok(opens.slice(1, capAt).every((open) => open === 1), 'a box still falling holds the run open')
  t.is(reasons[capAt], 'cap', 'the cap ends the run once the event is older than MAX_OPEN_MS')
  t.is(opens[capAt], 1, 'and the poll it ends on is still reported open')
  t.is(reasons[capAt + 1], 'window', 'a box still falling re-arms through the window test')
  t.is(opens[capAt + 1], 1, 'so the cap bounds a run, it does not end a cook')

  t.end()
})

test('lid detection - the switches decide what may be claimed', async (t) => {
  const detect = new LidDetect()
  detect.setMode('off')
  const base = new Date('2026-01-01T00:00:00Z')

  detect.observe(handPoll(180, 165), base)
  const off = detect.observe(handPoll(120, 165), new Date(Number(base) + 30 * 1000))
  t.is(off.open, null, 'detection switched off claims nothing')
  t.ok(off.perProbe.every((probe) => probe.armed === 0), 'and no probe is reported armed')
  t.is(off.noReference, false, 'a missing reference is a separate fact from detection being off')

  detect.setMode('auto')
  const resumed = detect.observe(handPoll(119, 165), new Date(Number(base) + 60 * 1000))
  t.is(resumed.open, 1, 'switching back on claims the plunge the history already shows')
  t.is(resumed.perProbe.find((probe) => probe.name === AIR).reason, 'window', 'the window test arms it, the history stayed warm while off')

  const silent = new LidDetect()
  silent.setReference(LID_REF_NONE)
  const none = silent.observe(handPoll(180, 165), base)
  t.is(none.noReference, true, 'the literal no-reference answer holds even with a food probe on the grill')
  t.is(none.open, null, 'and no claim is ever made')

  const blind = new LidDetect()
  const blindReport = blind.observe(handPoll(120, 165), 'not a clock')
  t.is(blindReport.open, null, 'a poll with no usable clock claims nothing')
  t.ok(blindReport.perProbe.every((probe) => probe.net === null && probe.step === null), 'and nothing is measured for it')

  t.end()
})

test('lid detection - the reference gate is REF_DROP_DEG wide', async (t) => {
  const base = new Date('2026-01-01T00:00:00Z')
  const gap = 30 * 1000

  const kept = new LidDetect()
  const rising = new LidDetect()

  for (let i = 0; i < 5; i++) {
    const air = i < 3 ? 180 : 150
    const stamp = new Date(Number(base) + i * gap)
    const keptReport = kept.observe(handPoll(air, 165 + i * 0.2), stamp)
    const risingReport = rising.observe(handPoll(air, 165 - i * 1.2), stamp)
    if (i !== 3) continue

    t.is(keptReport.open, 1, 'a food probe holding its heat lets the air plunge arm')
    t.is(keptReport.perProbe.find((probe) => probe.name === AIR).reason, 'plunge', 'through the single-step test')
    t.ok(risingReport.open === 0, 'a food probe falling past the gate holds the claim back')
    t.is(risingReport.perProbe.find((probe) => probe.name === AIR).reason, 'reference-fell', 'and says so')
  }

  const dropNet = (165 - 4 * 1.2) - 165
  t.ok(dropNet <= -REF_DROP_DEG, 'the drop that was held back is over the gate width')
  t.ok(Math.abs(0.2 * 4) < REF_DROP_DEG, 'the rise that was allowed is inside it')
  t.ok(plunge[9] - plunge[8] >= RECOVER_STEP_DEG, 'the recovery ramp in the cadence script counts as still rising')

  t.end()
})

test('lid detection - the tracks only remember what moves forward', async (t) => {
  const detect = new LidDetect()
  const base = new Date('2026-01-01T00:00:00Z')

  detect.observe(handPoll(180, 165), base)
  detect.observe(handPoll(120, 165), new Date(Number(base) + 30 * 1000))
  const back = detect.observe(handPoll(200, 165), new Date(Number(base) + 10 * 1000))
  const air = back.perProbe.find((probe) => probe.name === AIR)

  t.is(back.open, 1, 'the run the plunge armed is still open')
  t.ok(air.net === null || air.net > -WINDOW_DEG, 'a reading out of band is measured, not remembered')
  t.is(detect.tracks.get(AIR).seen.length, 2, 'and only the two forward readings are kept')

  const stalled = detect.observe(handPoll(121, 165), new Date(Number(base) + 30 * 1000))
  t.ok(stalled.perProbe.find((probe) => probe.name === AIR).step !== null, 'a co-millisecond poll still measures against the newest reading')
  t.is(detect.tracks.get(AIR).seen.length, 2, 'and it is not remembered twice')

  t.end()
})

test('lid detection - an override outranks the inference', async (t) => {
  const detect = new LidDetect()
  detect.setRole(AIR, 'food')
  detect.setRole(FOOD, 'air')
  const base = new Date('2026-01-01T00:00:00Z')

  const swap = (air, food) => {
    return handPoll(air, food)
  }

  detect.observe(swap(180, 190), base)
  const report = detect.observe(swap(180.2, 130), new Date(Number(base) + 30 * 1000))
  const air = report.perProbe.find((probe) => probe.name === FOOD)
  const gate = report.perProbe.find((probe) => probe.name === AIR)

  t.is(air.role, 'air', 'the probe the user set to air is the signal')
  t.is(gate.role, 'food', 'and the one set to food is the gate')
  t.is(air.armed, 1, 'the override arms the promoted probe, not the inferred one')
  t.is(air.armedAt, Number(base) + 30 * 1000, 'at the poll its plunge is reported on')
  t.is(report.open, 1, 'the session-wide flag follows the override')

  detect.reset()
  const after = detect.observe(swap(120, 180), new Date(Number(base) + 60 * 1000))
  t.is(detect.tracks.get(FOOD).armed, 0, 'a reset drops the armed phase the old grill was holding')
  t.is(after.open, 0, 'so a new grill starts its line down')

  t.end()
})

test('lid detection - the gate is the food probe with history', async (t) => {
  const base = new Date('2026-01-01T00:00:00Z')
  const gap = 30 * 1000

  function warm (first, second, index) {
    const sensors = [{ name: AIR, blower: BLOWER, tc: index === 4 ? 120 : 180 }]
    sensors.push({ name: first, blower: null, tc: 165 })
    if (index === 4) sensors.push({ name: second, blower: null, tc: 120 })

    return { stoker: { sensors: sensors, blowers: [{ id: BLOWER, name: AIR, on: 1 }] } }
  }

  const forward = new LidDetect()
  const reversed = new LidDetect()

  let last = null
  let flipped = null

  for (let i = 0; i < 5; i++) {
    last = forward.observe(warm('Food_A', 'Food_B', i), new Date(Number(base) + i * gap))
    flipped = reversed.observe(warm('Food_B', 'Food_A', i), new Date(Number(base) + i * gap))
  }

  last = last.perProbe.find((probe) => probe.name === AIR)
  flipped = flipped.perProbe.find((probe) => probe.name === AIR)

  t.is(last.reason, 'plunge', 'the steady probe with history is the gate, so the plunge arms')
  t.is(last.armed, 1, 'and the session-wide flag goes up')
  t.is(flipped.reason, 'plunge', 'reporting the probes in the other order picks the same gate')
  t.is(flipped.armed, 1, 'and the same claim')

  const cold = new LidDetect()
  cold.observe(warm('Food_A', 'Food_B', 0), base)
  const late = cold.observe(warm('Food_A', 'Food_B', 4), new Date(Number(base) + 180 * 1000))
  const coldAir = late.perProbe.find((probe) => probe.name === AIR)

  t.is(coldAir.reason, 'reference-history', 'a gate with no reading inside the window claims nothing')
  t.is(late.open, 0, 'and the session-wide flag says closed rather than making no claim')

  t.end()
})
