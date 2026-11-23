import test from 'tape'
import fs from 'node:fs'
import {
  LidPolicy,
  STEADY,
  ARMED,
  MODE_AUTO,
  MODE_OFF,
  MODE_ON,
  SLOPE_FLOOR,
  PLATEAU_EPS,
  MAX_TRANSIENT_MS
} from '../workers/lid-policy.mjs'

const SEC = 1000
const MINUTE = 60 * SEC

function feed (policy, name, series, target) {
  return series.map(([at, temp]) => {
    return policy.observe({ name, timestamp: at, temp, target })
  })
}

// the polls a decision series held the blower off, as [from, to] inclusive
function spans (decisions) {
  const found = []
  let open = null
  for (let i = 0; i < decisions.length; i += 1) {
    if (decisions[i].transient === 1 && open === null) open = i
    if (open !== null && decisions[i].transient === 0) {
      found.push([open, i - 1])
      open = null
    }
  }
  if (open !== null) found.push([open, decisions.length - 1])

  return found
}

const flat = []
for (let i = 0; i < 20; i += 1) {
  flat.push([i * 30 * SEC, 225 + (i % 2 ? 0.1 : -0.1)])
}

// a box closing down on its own: two degrees a minute
const cooling = []
for (let i = 0; i < 60; i += 1) {
  cooling.push([i * 30 * SEC, 225 - i])
}

// ten degrees a minute once the fall starts: steep for a steady box, but nothing
// like an open lid, so the arm has to wait for a second steep poll
const gradual = []
for (let i = 0; i < 12; i += 1) gradual.push([i * 30 * SEC, 225])
for (let i = 12; i < 19; i += 1) gradual.push([i * 30 * SEC, 225 - (i - 11) * 5])
for (let i = 19; i < 26; i += 1) gradual.push([i * 30 * SEC, 185 + (i - 18) * 7])
for (let i = 26; i < 34; i += 1) gradual.push([i * 30 * SEC, 231])

// sixteen degrees a minute: past three times the gate, one poll is enough
const plunge = []
for (let i = 0; i < 12; i += 1) plunge.push([i * 30 * SEC, 225])
for (let i = 12; i < 18; i += 1) plunge.push([i * 30 * SEC, 225 - (i - 11) * 8])
for (let i = 18; i < 24; i += 1) plunge.push([i * 30 * SEC, 165 + (i - 17) * 10])
for (let i = 24; i < 32; i += 1) plunge.push([i * 30 * SEC, 225])

// the same forty-five degree event the app sees at its own five second cadence
const fast = []
for (let i = 0; i < 20; i += 1) fast.push([i * 5 * SEC, 225])
for (let i = 20; i < 38; i += 1) fast.push([i * 5 * SEC, 225 - (i - 19) * 2.5])
for (let i = 38; i < 56; i += 1) fast.push([i * 5 * SEC, 180])
for (let i = 56; i < 74; i += 1) fast.push([i * 5 * SEC, 180 + (i - 55) * 2.5])
for (let i = 74; i < 92; i += 1) fast.push([i * 5 * SEC, 225])

// a box that falls and stays cold: it never gets back level at or over the target
const cold = []
for (let i = 0; i < 12; i += 1) cold.push([i * 30 * SEC, 225])
for (let i = 12; i < 18; i += 1) cold.push([i * 30 * SEC, 225 - (i - 11) * 12])
for (let i = 18; i < 44; i += 1) cold.push([i * 30 * SEC, 150])

// one freak reading, undone by the next one
const glitch = []
for (let i = 0; i < 12; i += 1) glitch.push([i * 30 * SEC, 225])
glitch.push([12 * 30 * SEC, 60])
for (let i = 13; i < 24; i += 1) glitch.push([i * 30 * SEC, 225])

test('the gate is floored at SLOPE_FLOOR', (t) => {
  const policy = new LidPolicy()
  const decisions = feed(policy, 'Pit', flat, null)

  t.ok(decisions[19].gate === SLOPE_FLOOR, 'a box reading the same number every poll still gets a gate')
  t.ok(decisions[19].transient === 0, 'and its jitter is not a fall')
  t.end()
})

test('a restarted worker ends the event it re-entered', (t) => {
  const policy = new LidPolicy()

  const reentered = []
  reentered.push(policy.observe({ name: 'Pit', timestamp: 0, temp: 140, armed: 0 }))
  reentered.push(policy.observe({ name: 'Pit', timestamp: MINUTE, temp: 141, target: 150 }))
  reentered.push(policy.observe({ name: 'Pit', timestamp: 2 * MINUTE, temp: 150, target: 150 }))
  reentered.push(policy.observe({ name: 'Pit', timestamp: 3 * MINUTE, temp: 150, target: 150 }))

  t.is(reentered[0].phase, ARMED, 'the persisted hold row puts the track back where it was')
  t.ok(reentered[0].gate === null, 'and that track has no band of its own')
  t.ok(reentered[1].net !== null && reentered[1].net > -SLOPE_FLOOR && reentered[1].mode === MODE_OFF, 'a box still under its target keeps the blower held off against the floor')
  t.is(reentered[2].mode, MODE_OFF, 'a box still climbing keeps the blower held off')
  t.is(reentered[3].phase, STEADY, 'the level, at-target box ends the event the re-entered track was in')
  t.is(reentered[3].mode, MODE_ON, 'and the blower is fed back rather than pinned under the floor to the cap')

  const blind = new LidPolicy()
  const stillFalling = []
  stillFalling.push(blind.observe({ name: 'Pit', timestamp: 0, temp: 140, armed: 0 }))
  stillFalling.push(blind.observe({ name: 'Pit', timestamp: MINUTE, temp: 120 }))

  t.is(stillFalling[1].mode, MODE_OFF, 'a box the re-entered track finds still falling keeps the hold')
  t.end()
})

test('a plunge before the band exists does not poison the band', (t) => {
  const poisoned = []
  poisoned.push([0, 225])
  poisoned.push([30 * SEC, 100])
  for (let i = 2; i < 7; i += 1) {
    poisoned.push([i * 30 * SEC, i % 2 ? 225.1 : 224.9])
  }
  poisoned.push([7 * 30 * SEC, 190])
  poisoned.push([8 * 30 * SEC, 170])

  const policy = new LidPolicy()
  const decisions = feed(policy, 'Pit', poisoned, 160)

  t.deepEqual(spans(decisions), [[7, 8]], 'the lid arms at the plunge even though an earlier plunge started the track')
  t.ok(decisions[6].gate === SLOPE_FLOOR, 'the band this sensor reports is the steady one, not the plunge')
  t.end()
})

test('a cooling curve is not a lid', (t) => {
  const policy = new LidPolicy()
  const decisions = feed(policy, 'Pit', cooling, 160)

  t.deepEqual(spans(decisions), [], 'two degrees a minute never arms')
  t.ok(decisions.every((d) => {
    return d.mode === MODE_AUTO
  }), 'nothing is claimed about the blower')
  t.ok(decisions[59].net < 0 && decisions[59].net > -SLOPE_FLOOR, 'the whole cooling curve reads inside the gate')
  t.end()
})

test('a run of steep polls arms on the second one', (t) => {
  const policy = new LidPolicy()
  const decisions = feed(policy, 'Pit', gradual, 160)

  t.deepEqual(spans(decisions), [[14, 25]], 'the fall and its recovery are one transient')
  t.ok(decisions[12].net > -SLOPE_FLOOR, 'the poll that starts the fall is not yet steep over the window')
  t.is(decisions[13].phase, STEADY, 'one steep poll is only counted')
  t.is(decisions[14].phase, ARMED, 'the second steep poll arms')
  t.ok(decisions[22].net > 0 && decisions[22].mode === MODE_OFF, 'the recovery ramp keeps the blower held off')
  t.is(decisions[26].phase, STEADY, `the transient ends once the box stalls within ${PLATEAU_EPS} of level`)
  t.end()
})

test('a plunge arms the poll it happens', (t) => {
  const policy = new LidPolicy()
  const decisions = feed(policy, 'Pit', plunge, 160)

  t.is(decisions[12].phase, ARMED, 'a fall three times steeper than the gate is already a lid')
  t.is(decisions[11].phase, STEADY, 'the poll before the lid is steady')
  t.deepEqual(spans(decisions), [[12, 24]], 'held off from the plunge poll to the stall')
  t.end()
})

test('one freak reading is one poll', (t) => {
  const policy = new LidPolicy()
  const decisions = feed(policy, 'Pit', glitch, 160)

  t.deepEqual(spans(decisions), [[12, 12]], 'a plunge the next poll undoes holds one poll')
  t.end()
})

test('a box that stays cold is held for a bounded time then fed back', (t) => {
  const policy = new LidPolicy()
  const decisions = feed(policy, 'Pit', cold, 180)
  const found = spans(decisions)

  t.deepEqual(found, [[12, 28]], 'the cold box is held from the plunge to the cap')
  t.is(found[0][1] - found[0][0], Math.floor(MAX_TRANSIENT_MS / (30 * SEC)), 'the hold covers MAX_TRANSIENT_MS of elapsed time and no more')
  t.is(decisions[29].mode, MODE_ON, 'a box held cold below its target is reported as needing feeding')
  t.is(decisions[30].mode, MODE_AUTO, 'the claim is what ended the transient: the user mode governs after it')
  t.end()
})

test('the rate is what matters, not the poll count', (t) => {
  const policy = new LidPolicy()
  const decisions = feed(policy, 'Pit', fast, 160)
  const found = spans(decisions)

  const fallStarts = 20 * 5 * SEC
  const armedAt = fast[found[0][0]][0]
  t.is(found.length, 1, 'one event')
  t.ok(armedAt - fallStarts <= 15 * SEC, 'the five second cadence arms within 15 s of the fall starting')
  t.ok(
    decisions.filter((d) => {
      return d.transient === 1
    }).length > 10,
    'the hold spans many polls because the app polls often, not because the lid is long'
  )

  const stretched = []
  for (let i = 0; i <= 40; i += 1) {
    stretched.push([i * 15 * SEC, 225 - i])
  }
  const stretchedPolicy = new LidPolicy()
  t.deepEqual(spans(feed(stretchedPolicy, 'Pit', stretched, 160)), [], 'the same degrees spread over ten minutes is under the gate')
  t.end()
})

test('no history means no claim', (t) => {
  const policy = new LidPolicy()
  const decisions = feed(policy, 'Pit', [[0, 225], [30 * SEC, 224], [60 * SEC, 120]], 160)

  t.is(decisions[2].phase, STEADY, 'two readings cannot say what noise this probe makes, so nothing arms')
  t.end()
})

test('an unplugged probe says nothing about the box', (t) => {
  const policy = new LidPolicy()
  feed(policy, 'Pit', flat, null)

  const poisoned = policy.observe({ name: 'Pit', timestamp: 20 * 30 * SEC, temp: null, target: null })
  t.is(poisoned.net, null, 'a null reading does not become a rate')
  t.is(poisoned.transient, 0, 'and does not arm or un-arm anything')
  t.ok(Number.isFinite(poisoned.gate), 'the band is still the steady one')
  t.ok(Number.isFinite(poisoned.level), 'and the level the caller feeds back to is a temperature')

  const fed = policy.observe({ name: 'Pit', timestamp: 21 * 30 * SEC, temp: 225, target: null })
  t.is(fed.phase, STEADY, 'the box is still steady after the probe is put back')
  t.end()
})

test('an unplugged poll inside a hold keeps the hold', (t) => {
  const policy = new LidPolicy()
  const armed = feed(policy, 'Pit', plunge.slice(0, 13), null)
  t.is(armed[12].phase, ARMED, 'the fall armed')

  const blind = policy.observe({ name: 'Pit', timestamp: 13 * 30 * SEC, temp: null, target: null })
  t.is(blind.mode, MODE_OFF, 'the null reading still asks for the blower held off')
  t.is(blind.transient, 1, 'and the series still says the transient is open')
  t.is(blind.phase, ARMED, 'and the event is where it was')
  t.end()
})

test('an unplugged probe says nothing about the box', (t) => {
  const policy = new LidPolicy()
  feed(policy, 'Pit', flat, null)
  const poisoned = policy.observe({ name: 'Pit', timestamp: 20 * 30 * SEC, temp: null, target: null })

  t.is(poisoned.net, null, 'a null reading does not become a rate')
  t.is(poisoned.transient, 0, 'and does not arm or un-arm anything')
  t.ok(Number.isFinite(poisoned.gate), 'the band is still the steady one')

  const fed = policy.observe({ name: 'Pit', timestamp: 21 * 30 * SEC, temp: 225, target: null })
  t.is(fed.phase, STEADY, 'the box is still steady after the probe is put back')
  t.ok(Number.isFinite(fed.level), 'and the level the caller would feed back to is a temperature')

  const armedPolicy = new LidPolicy()
  const armed = feed(armedPolicy, 'Pit', plunge, null)
  t.is(armed[12].phase, ARMED, 'a fall after the unplugged poll still arms')
  t.end()
})

test('the hold is per sensor', (t) => {
  const policy = new LidPolicy()
  t.is(policy.steady('Pit'), false, 'a sensor with no readings has no state yet')

  feed(policy, 'Pit', cold.slice(0, 20), 180)
  t.ok(policy.transient('Pit'), 'the pit is held off')
  t.is(policy.transient('Grate'), false, 'the grate is untouched by the pit falling')

  feed(policy, 'Grate', cooling, 160)
  t.ok(policy.steady('Grate'), 'a cooling grate stays steady while a falling pit does not')
  t.ok(policy.transient('Pit'), 'and the pit is still held off')

  policy.forget('Pit')
  t.is(policy.transient('Pit'), false, 'forgetting a sensor drops its state')
  t.end()
})

test('cook replay', (t) => {
  const records = []
  let buffer = null
  for (const line of fs.readFileSync('2025-thanksgiving.jsonl', 'utf8').split('\n')) {
    if (line.startsWith('{ "timestamp"')) {
      if (buffer) buffer.stamp = JSON.parse(line).timestamp
      continue
    }
    if (line.startsWith('{"stoker":')) {
      if (buffer) records.push(buffer)
      buffer = { raw: line }
      continue
    }
    if (buffer) buffer.raw += '\n' + line
  }
  if (buffer) records.push(buffer)

  t.is(records.length, 583, 'the captured cook is 583 polls')

  // the first 130 polls of the capture carry no stamp line, so the replay gives
  // them the cadence the stamped stretch shows: 30 s
  let stamp = null
  let previous = null
  const polls = records.map((record) => {
    const stoker = JSON.parse(record.raw).stoker
    if (record.stamp) stamp = new Date(record.stamp).getTime()
    else if (previous !== null) stamp = previous + 30 * SEC
    else stamp = 0
    previous = stamp

    const sensor = stoker.sensors.find((s) => s.name === 'BGE_Temp')

    return {
      at: stamp,
      temp: sensor.tc,
      target: sensor.ta,
      blowerOn: stoker.blowers.some((b) => b.on === 1)
    }
  })

  t.ok(polls.every((poll) => poll.at !== null), 'every poll has a wall clock')

  const policy = new LidPolicy()
  const decisions = polls.map((poll) => {
    return policy.observe({ name: 'BGE_Temp', timestamp: poll.at, temp: poll.temp, target: poll.target })
  })
  const found = spans(decisions)

  t.deepEqual(found, [[373, 382], [384, 398]], 'only the two lid events are armed, and nothing else is')
  t.is(
    decisions.filter((d) => {
      return d.transient === 1
    }).length,
    25,
    'the whole cook is held off for 25 polls of 583'
  )

  const fed = polls.slice(384, 399).filter((poll) => poll.blowerOn).length
  t.is(fed, 6, 'the device fed its own blower for six polls of the second hold')
  t.is(decisions[389].mode, MODE_OFF, 'including a poll where the box was falling and the blower was running')
  t.ok(polls[389].temp < polls[389].target && polls[389].blowerOn, 'that poll is the device target saying feed, the fall saying otherwise')

  t.is(decisions[372].phase, STEADY, 'the poll before the first lid is steady')
  t.is(decisions[373].phase, ARMED, 'the plunge arms the poll it happens')
  t.ok(polls[373].temp < polls[372].temp - 40, 'the box lost forty two degrees in one poll')
  t.is(decisions[383].phase, STEADY, 'the gap between the lids is steady')
  t.is(decisions[384].phase, ARMED, 'the second lid arms the poll it happens')
  t.is(decisions[399].phase, STEADY, 'the second hold ends where the box stopped climbing')
  t.is(decisions[405].phase, STEADY, 'the settled stretch after is steady')
  t.end()
})
