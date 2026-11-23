import test from 'tape'
import tmpDir from 'test-tmp'
import { Store, toHex } from '../workers/store/index.mjs'
import { BlowerControl, ON_MARGIN } from '../workers/blower-control.mjs'
import Stoker from '../workers/stoker.js'
import StokerII from 'mock-rocks-bbq-stokerii'
import { targetConfigKey, lidAssistConfigKey, blowerNameConfigKey, holdConfigKey, sentinelConfigKey, LID_TRANSIENT_FIELD_PREFIX } from '../field-names.mjs'

const PIT_ID = '5D000012BCE31030'
const GRATE_ID = '5222222222222222'
const BLOWER_ID = '500000002BEE5C3A'

// what `on` asks the stoker for: above the level the probe was left at, so the
// device feeds up to it and stops itself, capped at the probe's own high limit
// because nothing outside `tl..th` is known to be taken. the fixtures say the rule
// rather than the temperature it happens to give, so retuning `ON_MARGIN` moves the
// fixtures with it instead of breaking the suite
const feed = (appTarget, th) => {
  if (th === null || !Number.isFinite(th)) return appTarget + ON_MARGIN

  return Math.min(appTarget + ON_MARGIN, th)
}

// the policy judges rates over elapsed time, so the fixture hands `apply` the
// wall clock of each poll it carries: thirty seconds apart, the cadence of the
// captured cooks
let stamp = 0
const clock = () => {
  stamp += 30 * 1000

  return stamp
}

// the hold end to end. This is what proves the hold is a fact about the box and
// not about the app's own rows: the device starts the firebox when ANY probe
// assigned to it reads under its target, so under its own targeting the device
// keeps the firebox running through the whole fall, a falling probe reads under
// its target the whole time. The second probe of the blower is what makes that
// disagreement visible - a hold that only pinned the falling probe would leave
// the firebox running on the other one's reading
test('the hold over a real stoker and device', async (t) => {
  const store = new Store({ path: await tmpDir(t) })

  const device = new StokerII([
    {
      id: PIT_ID,
      name: 'Pit',
      target: 180,
      low: 40,
      high: 250,
      blower: BLOWER_ID,
      current: { type: 'fixed', value: 176 }
    },
    {
      id: GRATE_ID,
      name: 'Grate',
      target: 180,
      low: 40,
      high: 250,
      blower: BLOWER_ID,
      current: { type: 'fixed', value: 150 }
    }
  ], [
    { id: BLOWER_ID, name: 'Firebox' }
  ])
  const server = device.listen(3443, '127.0.0.1')
  await new Promise((bound) => {
    server.once('listening', bound)
  })

  const stoker = new Stoker('127.0.0.1:3443', 60 * 1000)
  const polls = []
  const forms = []
  const failed = []
  stoker.on('data', (data) => {
    polls.push(data)
  })
  stoker.on('post', (form) => {
    forms.push(form)
  })
  stoker.on('error', (err) => {
    failed.push(err)
  })

  const session = await store.createSession({ name: 'held lid' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(targetConfigKey(hex, 'Pit'), 180)
  await store.set(lidAssistConfigKey(hex, BLOWER_ID), 'assist')

  // the mock reports `tc` from its `current`, so the cook is scripted by moving
  // that number: a box stalling under its target, a lid, a recovery, a stall
  const pit = device.sensors[0]
  const grate = device.sensors[1]
  const poll = (tc) => {
    pit.current = { type: 'fixed', value: tc }

    return stoker.getData()
  }

  const control = new BlowerControl()
  const writes = []
  const posted = []
  const steer = (sensorId, ta) => {
    writes.push([sensorId, ta])

    return stoker.setTarget(sensorId, ta)
  }

  const seen = []
  const temps = [176, 176.2, 175.8, 176.1, 176, 175.9, 176.2, 176, 140, 138, 135, 150, 170, 181, 182, 182]
  const run = async (from, to) => {
    for (let i = from; i < to; i += 1) {
      await poll(temps[i])
      seen.push(await control.apply(store, polls[polls.length - 1], steer, clock()))
      posted.push(writes.length)
    }
  }

  // the cook is walked up to the middle of a hold, then handed to a fresh actuator,
  // which is all a restarted worker has: no track, only the rows in the ledger
  await run(0, 13)

  t.is(await store.get(holdConfigKey('Pit')), seen[8].decisions[0].armedAt, 'the hold was recorded beside the sentinel row when it armed')
  const restart = await new BlowerControl().apply(store, polls[12], steer, seen[12].decisions[0].timestamp)
  t.ok(restart.decisions[0].phase === 'armed', 'the fresh worker re-entered the transient it was never in')
  t.ok(restart.decisions.every((claim) => {
    return claim.mode === 'off'
  }), 'and holds the whole blower off again')
  t.is(restart.applied.length, 0, 'the device already sits there, so nothing is written')
  t.is(restart.errors.length, 0, 'and the box is not fed back in the middle of the fall')
  t.is(writes.length, 2, 'nothing was written for that')

  await run(13, temps.length)
  await poll(182)

  const pitOf = (data) => {
    return data.stoker.sensors.find((sensor) => sensor.id === PIT_ID)
  }
  const heldPolls = polls.slice(9, 16)

  t.ok(seen.slice(0, 8).every((entry) => {
    return entry.applied.length === 0
  }), 'a stalling box writes nothing')
  t.is(posted[7], 0, 'and the stoker is not touched for it')

  t.ok(polls.slice(0, 9).every((data) => {
    return data.stoker.blowers[0].on === 1
  }), 'the firebox runs the whole time the box reads under its own target')
  t.is(seen[8].applied.length, 2, 'the plunge poll steers every probe of that blower')
  t.ok(seen[8].applied.every((entry) => {
    return entry.mode === 'off' && entry.ta === 39
  }), 'all of them under the probe floor')
  t.is(posted[8], 2, 'two writes')
  t.is(forms[0]['ta' + PIT_ID], 39, 'the stoker was told the falling probe')
  t.is(forms[1]['ta' + GRATE_ID], 39, 'and the probe of the same blower that never fell')

  t.ok(heldPolls.every((data) => {
    return data.stoker.blowers[0].on === 0
  }), 'the device itself stops the firebox through the fall and its recovery')
  t.ok(heldPolls.every((data) => {
    return data.stoker.sensors.every((sensor) => sensor.ta === 39)
  }), 'and it did that because every probe of the blower sits under its floor, not one of them')
  t.ok(seen.slice(9, 15).every((entry) => {
    return entry.applied.length === 0 && entry.errors.length === 0
  }), 'a held poll already sitting at the sentinel posts nothing new')
  t.ok(seen.slice(9, 15).every((entry) => {
    return entry.decisions[0].transient === 1 && entry.decisions[0].mode === 'off'
  }), 'and every one of those polls still reports the hold, which is what the series and the disclosure read')

  t.is(seen[15].applied.length, 2, 'the poll that ends the transient feeds every probe of the blower back')
  t.ok(seen[15].applied[0].mode === 'on' && seen[15].applied[0].ta === feed(180, 250), 'the falling probe fed back over the session target, at the probe limit')
  t.ok(seen[15].applied[1].mode === 'on' && seen[15].applied[1].ta === feed(150, 250), 'the co-probe fed back over where it was holding itself')
  t.is(writes.length, 4, 'the fall and the feed back are the only writes')
  t.is(forms[2]['ta' + PIT_ID], feed(180, 250), 'the feed back went over the stoker')
  t.is(forms[3]['ta' + GRATE_ID], feed(150, 250), 'for both probes')

  t.is(pitOf(polls[16]).ta, feed(180, 250), 'the device took the feed back as the falling probe target')
  t.is(pitOf(polls[16]).tc, 182, 'the box is back where it was')
  t.is(polls[16].stoker.blowers[0].on, 1, 'and the firebox runs again')
  t.ok(feed(180, 250) > 180, 'the feed back sits over the session target rather than at it: the margin is what feeds')
  t.ok(feed(150, 250) <= 250, 'and never outside the window the probe reports: the stoker takes what is posted')
  t.is(await store.get(sentinelConfigKey('Pit')), feed(180, 250), 'the ledger knows the falling probe sits at the fed back sentinel')
  t.is(await store.get(sentinelConfigKey('Grate')), feed(150, 250), 'and so knows the co-probe was brought back, not left pinned')
  t.is(await store.get(holdConfigKey('Pit')), null, 'the hold row is cleared once the transient is over')

  t.ok(seen.every((entry) => {
    return entry.errors.length === 0
  }), 'nothing failed and no probe disagreed with what the app asked for')
  t.is(failed.length, 0, 'the stoker took every write')

  const points = await store.getSessionDatapoints(session.id)
  const transient = points.filter((p) => {
    return p.name.indexOf(LID_TRANSIENT_FIELD_PREFIX) === 0
  })
  t.is(transient.length, points.filter((p) => {
    return p.name.indexOf(`${LID_TRANSIENT_FIELD_PREFIX}Pit`) === 0
  }).length + points.filter((p) => {
    return p.name.indexOf(`${LID_TRANSIENT_FIELD_PREFIX}Grate`) === 0
  }).length, 'every poll of this cook recorded a transient for both probes of the blower')
  t.ok(transient.every((p) => {
    return p.tempCurrent === 0 || p.tempCurrent === 1
  }), 'and the series only ever carries the flag')

  const flagged = new Map()
  for (const point of transient) {
    if (point.name !== `${LID_TRANSIENT_FIELD_PREFIX}Pit`) continue
    flagged.set(Number(point.timestamp), point.tempCurrent)
  }
  const decided = seen.concat([restart])
  t.ok(decided.every((entry) => {
    const claim = entry.decisions[0]
    return flagged.get(claim.timestamp) === claim.transient
  }), 'the recorded transient series says what that poll decided, at the poll it was decided for')
  t.is(flagged.get(seen[15].decisions[0].timestamp), 0, 'the poll that ended the transient records the transient closed')
  t.is(await store.get(blowerNameConfigKey(BLOWER_ID)), 'Firebox', 'the name the device calls the blower is recorded from its own poll')

  stoker.close()
  device.close()

  await store.db.close()
})
