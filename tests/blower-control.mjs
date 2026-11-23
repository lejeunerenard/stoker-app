import test from 'tape'
import tmpDir from 'test-tmp'
import { Store, toHex } from '../workers/store/index.mjs'
import { BlowerControl, MIN_TARGET, ON_MARGIN } from '../workers/blower-control.mjs'
import Stoker from '../workers/stoker.js'
import StokerII from 'mock-rocks-bbq-stokerii'
import { targetConfigKey, controlConfigKey, lidAssistConfigKey, blowerNameConfigKey, BLOWER_NAME_CONFIG_PREFIX, holdConfigKey, sentinelConfigKey, LID_TRANSIENT_FIELD_PREFIX } from '../field-names.mjs'

const PIT_ID = '5D000012BCE31030'
const GRATE_ID = '5222222222222222'
const LID_ID = '5333333333333333'
const AMBIENT_ID = '5111111111111111'
const BLOWER_ID = '500000002BEE5C3A'

// what `apply` is handed is always a poll the stoker reported: the ids it writes
// are the ids that poll carried, only probes carrying a blower are steered, and
// the limits come from the poll too
const POLL = {
  stoker: {
    sensors: [
      { id: PIT_ID, name: 'Pit', ta: 225, tl: 40, th: 250, tc: 210, blower: BLOWER_ID },
      { id: GRATE_ID, name: 'Grate', ta: null, tl: null, th: null, tc: 100, blower: BLOWER_ID },
      { id: LID_ID, name: 'Lid', ta: null, tl: null, th: 220, tc: 150, blower: BLOWER_ID },
      { id: AMBIENT_ID, name: 'Ambient', ta: null, tl: null, th: null, tc: 40, blower: null }
    ],
    blowers: [{ id: BLOWER_ID, name: 'Firebox', on: 1 }]
  }
}

const posts = []
const write = (sensorId, ta) => {
  posts.push([sensorId, ta])
}

const wrote = (ta) => {
  return posts.some(([, posted]) => posted === ta)
}

// what `on` asks the stoker for: above the app target, so the device feeds up to it
// and stops itself, and capped at the probe's own high limit because nothing outside
// `tl..th` is known to be taken. The fixtures say the rule through this rather than
// the temperature it happens to produce, so retuning `ON_MARGIN` moves the fixtures
// with it instead of breaking the suite
const feed = (appTarget, th) => {
  if (th === null || !Number.isFinite(th)) return appTarget + ON_MARGIN

  return Math.min(appTarget + ON_MARGIN, th)
}

// what the stoker reports a blower did: it runs while any probe set to it reads
// under that probe's target, so a fixture's blower flag is derived from the
// probes that fixture carries, which is what a device reports. A flag written by
// hand beside probes that do not add up to it is a poll the device could not
// produce, and the divergence check is what reads the difference
function blowerFlag (sensors) {
  return {
    id: BLOWER_ID,
    name: 'Firebox',
    on: sensors.some((sensor) => {
      return sensor.blower === BLOWER_ID && sensor.tc < sensor.ta
    }) ? 1 : 0
  }
}

// `apply` is handed the wall clock of the poll it is handling, which is what the
// lid policy judges rates by. The polls these fixtures carry read the same
// temperatures poll after poll, so the policy has a noise band and no claim
const clock = () => {
  stamp += 30 * 1000

  return stamp
}
let stamp = 0

// what a following poll carries once the stoker took a write: the probe reporting
// the value the app asked for. the row says what was asked and the poll says
// what sits, so agreeing is what means nothing is to be written
const at = (id, ta) => {
  const sensors = POLL.stoker.sensors.map((sensor) => {
    return sensor.id === id ? Object.assign({}, sensor, { ta }) : sensor
  })

  return {
    stoker: {
      sensors,
      blowers: [blowerFlag(sensors)]
    }
  }
}

test('blower control', async (t) => {
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'control test' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)

  const control = new BlowerControl()
  let res = null

  await store.set(targetConfigKey(hex, 'Pit'), 165)

  res = await control.apply(store, POLL, write, clock())
  t.is(posts.length, 0, 'an unset mode posts nothing')
  t.is(res.applied.length, 0, 'nothing was steered')
  t.is(res.errors.length, 0, 'nothing failed')

  await store.set(controlConfigKey(hex, 'Pit'), 'auto')
  res = await control.apply(store, POLL, write, clock())
  t.is(posts.length, 0, '`auto` posts nothing')

  await store.set(controlConfigKey(hex, 'Pit'), 'bogus')
  res = await control.apply(store, POLL, write, clock())
  t.is(posts.length, 0, 'a mode the app cannot write does not steer')

  await store.set(controlConfigKey(hex, 'Pit'), 'on')
  res = await control.apply(store, POLL, write, clock())
  t.is(posts.length, 1, 'one post for the new mode')
  t.ok(posts[0][0] === PIT_ID, 'the write carries the id the poll reported for that sensor')
  t.ok(wrote(feed(165, 250)), '`on` writes over the app target so the device feeds up to it')
  const pitSentinel = await store.get(sentinelConfigKey('Pit'))
  t.ok(pitSentinel > 165, 'the taken `on` sits over the app target rather than at it: the margin is what feeds')
  t.ok(pitSentinel <= 250, 'and never above the high limit the probe reports: the window is what the stoker takes')
  t.is(pitSentinel, feed(165, 250), 'what was written is recorded against the probe')
  t.is(res.applied.length, 1, 'the pit was steered')

  res = await control.apply(store, at(PIT_ID, feed(165, 250)), write, clock())
  t.is(posts.length, 1, 'a sentinel the device already sits at posts nothing again')
  t.is(res.applied.length, 0, 'nothing to report steered')

  // a restarted worker has no memory of the write and still does not re-POST it
  res = await new BlowerControl().apply(store, at(PIT_ID, feed(165, 250)), write, clock())
  t.is(posts.length, 1, 'a fresh actuator reads the recorded sentinel, it does not re-POST')
  t.is(res.applied.length, 0, 'nothing to report steered')

  // an app target this close to the probe's high limit lands on the cap: the
  // sentinel is still a new one, and it is the limit rather than over it
  await store.set(targetConfigKey(hex, 'Pit'), 240)
  res = await control.apply(store, at(PIT_ID, feed(165, 250)), write, clock())
  t.is(posts.length, 2, 'an edited target is a new sentinel')
  t.ok(wrote(feed(240, 250)), 'the steered temp follows the edited app target, to the cap')
  t.ok(feed(240, 250) === 250, 'a target the margin would put over the window moves the sentinel to the limit rather than past it')
  t.is(await store.get(sentinelConfigKey('Pit')), feed(240, 250), 'the recorded sentinel is what was written')

  await store.set(controlConfigKey(hex, 'Pit'), 'off')
  res = await control.apply(store, at(PIT_ID, feed(240, 250)), write, clock())
  t.is(posts.length, 3, '`off` writes once')
  t.ok(wrote(39), 'off writes under the probe floor so no reading feeds')

  // the device was pushed out of band: the row says the app asked for 39 and the
  // probe reports something else, so the app steers it again
  res = await control.apply(store, at(PIT_ID, 100), write, clock())
  t.is(posts.length, 4, 'a probe the device left is steered again')
  t.is(res.applied.length, 1, 'the re-steer is reported')
  t.is(res.errors.length, 1, 'the disagreement is said')
  t.ok(res.errors[0].message.indexOf('is not at the 39') !== -1, 'the message says what disagrees')

  res = await control.apply(store, at(PIT_ID, 100), write, clock())
  t.is(posts.length, 5, 'the disagreement is tried again')
  t.is(res.errors.length, 0, 'only the first disagreement is announced')

  res = await control.apply(store, at(PIT_ID, 100), write, clock())
  t.is(posts.length, 6, 'and once more')
  t.is(res.errors.length, 0, 'nothing more said')

  res = await control.apply(store, at(PIT_ID, 100), write, clock())
  t.is(posts.length, 6, 'a probe that will not sit still stops being written')
  t.is(res.applied.length, 0, 'nothing written')
  t.is(res.errors.length, 0, 'nothing more said')

  await store.set(controlConfigKey(hex, 'Pit'), 'auto')
  res = await control.apply(store, at(PIT_ID, 39), write, clock())
  t.is(posts.length, 6, 'auto writes nothing')
  t.is(await store.get(sentinelConfigKey('Pit')), 39, 'auto does not forget the device sits at the app sentinel')

  await store.set(controlConfigKey(hex, 'Grate'), 'off')
  res = await control.apply(store, POLL, write, clock())
  t.is(posts.length, 7, 'a probe with no floor of its own is still steered')
  t.ok(posts.some(([id, ta]) => id === GRATE_ID && ta === MIN_TARGET - 1), 'a probe with no floor steers under the app floor')

  await store.set(controlConfigKey(hex, 'Ambient'), 'on')
  res = await control.apply(store, at(GRATE_ID, MIN_TARGET - 1), write, clock())
  t.is(posts.length, 7, 'a probe with no blower assigned is never written')
  t.is(await store.get(sentinelConfigKey('Ambient')), null, 'nothing is recorded for it')

  await store.set(controlConfigKey(hex, 'Grate'), 'on')
  res = await control.apply(store, POLL, write, clock())
  t.is(posts.length, 7, 'a blower-assigned probe with no app target is left alone')
  t.is(await store.get(sentinelConfigKey('Grate')), MIN_TARGET - 1, 'holding it off is still recorded: the app cannot un-steer')

  await store.set(targetConfigKey(hex, 'Lid'), 225)
  await store.set(controlConfigKey(hex, 'Lid'), 'on')
  res = await control.apply(store, POLL, write, clock())
  t.is(posts.length, 8, 'the lid probe is steered')
  t.ok(wrote(feed(225, 220)), 'the sentinel is capped at the probe high limit')
  t.is(res.errors.length, 1, 'a target over the window is reported')
  t.is(
    res.errors[0].message,
    'Lid target 225 is over its 220 high limit, the stoker is fed to the limit instead',
    'the message is text the renderer can show'
  )

  res = await control.apply(store, at(LID_ID, feed(225, 220)), write, clock())
  t.is(posts.length, 8, 'the capped sentinel is not re-posted')
  t.is(res.errors.length, 0, 'the over-window target is not said again every poll')

  const failing = (sensorId, ta) => {
    const err = Error('the stoker did not take the write')
    err.code = 'EWRITE'
    throw err
  }

  await store.set(controlConfigKey(hex, 'Lid'), 'off')
  res = await control.apply(store, POLL, failing, clock())
  t.is(posts.length, 8, 'a rejected write accepts nothing')
  t.is(res.errors.length, 1, 'the failure is reported')
  t.is(res.errors[0].message, 'EWRITE the stoker did not take the write', 'the code is in the text so the bridge can carry it')

  res = await control.apply(store, POLL, failing, clock())
  t.is(res.errors.length, 1, 'the retry is reported')

  res = await control.apply(store, POLL, failing, clock())
  t.is(res.errors.length, 1, 'the last attempt is reported')
  t.ok(res.errors[0].message.indexOf('stopped being steered') !== -1, 'the budget being spent is said once')

  res = await control.apply(store, POLL, failing, clock())
  t.is(res.errors.length, 0, 'past the budget nothing is written or said')

  // an app target the window can still express above its floor: the sentinel moves
  // off the cap, so the write is new and the budget restarts for it
  await store.set(targetConfigKey(hex, 'Lid'), 120)
  await store.set(controlConfigKey(hex, 'Lid'), 'on')
  res = await control.apply(store, POLL, write, clock())
  t.is(posts.length, 9, 'a new sentinel gets a fresh budget')
  t.ok(wrote(feed(120, 220)), 'and is written')

  const other = await store.createSession({ name: 'queued switch' })
  const hexOther = toHex(other.id.key)
  await store.set(targetConfigKey(hexOther, 'Pit'), 150)
  await store.set(controlConfigKey(hexOther, 'Pit'), 'on')

  const [, queued] = await Promise.all([
    store.set('currentSession', hexOther),
    control.apply(store, POLL, write, clock())
  ])
  t.is(queued.applied.length, 1, 'a session switch queued ahead is seen, not walked over')
  t.ok(wrote(feed(150, 250)), 'steering followed the session that is current, not the one left')
  t.is(posts.length, 10, 'and only that session was steered')

  await store.set('currentSession', '')
  res = await control.apply(store, POLL, write, clock())
  t.is(res.applied.length, 0, 'no session means no mode to apply')
  t.is(posts.length, 10, 'nothing steered')

  // end to end: the actuator writes through a real stoker to a real device, and
  // what the device reports is what the next poll carries
  const device = new StokerII([
    {
      id: PIT_ID,
      name: 'Pit',
      target: 165,
      low: 32,
      high: 250,
      blower: BLOWER_ID,
      current: { type: 'fixed', value: 73 }
    }
  ], [
    { id: BLOWER_ID, name: 'Firebox' }
  ])
  const server = device.listen(3442, '127.0.0.1')
  await new Promise((bound) => {
    server.once('listening', bound)
  })

  const stoker = new Stoker('127.0.0.1:3442', 60 * 1000)
  const polls = []
  const posts2 = []
  const errors2 = []
  stoker.on('data', (data) => {
    polls.push(data)
  })
  stoker.on('post', (form) => {
    posts2.push(form)
  })
  stoker.on('error', (e) => {
    errors2.push(e)
  })

  const e2e = await store.createSession({ name: 'device session' })
  const e2eHex = toHex(e2e.id.key)
  await store.set('currentSession', e2eHex)
  await store.set(targetConfigKey(e2eHex, 'Pit'), 165)
  await store.set(controlConfigKey(e2eHex, 'Pit'), 'on')

  // a fresh actuator for a different device: the lid policy tracks a probe by
  // name, and the fixture above read this name at a hundred and forty degrees
  // hotter than this device does, which is a fall that policy would arm on
  const e2eControl = new BlowerControl()

  await stoker.getData()
  const steered = await e2eControl.apply(store, polls[0], (sensorId, ta) => {
    return stoker.setTarget(sensorId, ta)
  }, clock())
  t.is(steered.applied.length, 1, 'the session mode was applied to the device')
  t.is(posts2.length, 1, 'the write went over the stoker transport')
  t.is(posts2[0]['ta' + PIT_ID], feed(165, 250), 'the form key is the probe id and the value is the sentinel')

  await stoker.getData()
  t.is(polls[1].stoker.sensors[0].ta, feed(165, 250), 'the device took the sentinel as its probe target')
  t.is(polls[1].stoker.blowers[0].on, 1, 'the blower runs under a target the probe reads under')

  await e2eControl.apply(store, polls[1], (sensorId, ta) => {
    return stoker.setTarget(sensorId, ta)
  }, clock())
  t.is(posts2.length, 1, 'the unchanged sentinel is not posted again')

  // `auto` is inert: it posts nothing, and the device stays where the app left it
  await store.set(controlConfigKey(e2eHex, 'Pit'), 'auto')
  const inert = await e2eControl.apply(store, polls[1], (sensorId, ta) => {
    return stoker.setTarget(sensorId, ta)
  }, clock())
  t.is(inert.applied.length, 0, 'auto writes nothing')
  t.is(posts2.length, 1, 'the device is not written again')
  t.is(await store.get(sentinelConfigKey('Pit')), feed(165, 250), 'the app still knows the device sits at its sentinel')

  // a new session cannot seed its target from a probe the app is driving: the
  // device reports 170, which is the sentinel, and the sentinel row is what says
  // so — after a worker restart, since the row is in the ledger
  const restart = await store.createSession({ name: 'after restart' })
  await store.set('currentSession', toHex(restart.id.key))
  t.is(await store.seedTargets(polls[1]), 0, 'a new session seeds nothing from the control channel')
  t.is(await store.get(targetConfigKey(toHex(restart.id.key), 'Pit')), null, 'that session has no target until the form sets one')

  t.is(errors2.length, 0, 'nothing failed on the device path')

  stoker.close()
  device.close()

  await store.db.close()
})

test('the lid holds the blower off', async (t) => {
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'lid test' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(targetConfigKey(hex, 'Pit'), 180)
  await store.set(controlConfigKey(hex, 'Pit'), 'auto')

  const lidPosts = []
  let deviceTa = 180
  const write = (sensorId, ta) => {
    deviceTa = ta
    lidPosts.push([sensorId, ta])
  }

  // a box holding two hundred and twelve, an open lid, a recovery, and the box
  // settling back where it was. what each poll reports for `ta` is what the
  // device was last written, which is how a fall and a taken write look together
  const temps = [212, 212.4, 211.8, 212.1, 212, 211.6, 212.3, 212, 212, 168, 150, 145, 150, 165, 180, 195, 205, 210, 211, 212]
  const poll = (tc) => {
    return {
      stoker: {
        sensors: [{ id: PIT_ID, name: 'Pit', ta: deviceTa, tl: 40, th: 250, tc, blower: BLOWER_ID }],
        blowers: [{ id: BLOWER_ID, name: 'Firebox', on: tc < deviceTa ? 1 : 0 }]
      }
    }
  }

  const control = new BlowerControl()
  const seen = []
  for (const tc of temps) {
    seen.push(await control.apply(store, poll(tc), write, clock()))
  }

  t.ok(seen.slice(0, 9).every((res) => {
    return res.applied.length === 0 && res.errors.length === 0
  }), 'a steady box writes nothing')
  t.is(lidPosts.length, 0, 'a session that never asked for the lid assist is not written for a fall')
  t.ok(seen[9].decisions.some((claim) => {
    return claim.transient === 1 && claim.mode === 'auto' && claim.assist === false
  }), 'the fall is reported as a transient the session chose not to act on')

  await store.set(lidAssistConfigKey(hex, BLOWER_ID), 'assist')
  const assisted = new BlowerControl()
  const run = []
  for (const tc of temps) {
    run.push(await assisted.apply(store, poll(tc), write, clock()))
  }

  t.is(lidPosts.length, 2, 'the fall is written once and the recovery once')
  t.is(lidPosts[0][1], 39, 'the fall writes under the probe floor')
  t.is(lidPosts[1][1], feed(180, 250), 'the recovery feeds back to the session target')
  t.is(run[9].applied.length, 1, 'the plunge poll is steered')
  t.is(run[9].applied[0].mode, 'off', 'an assisted session is steered off by the fall')
  t.is(run[9].applied[0].transient, 1, 'and said to be for the transient')
  t.is(run[19].applied[0].mode, 'on', 'the poll that ends the transient feeds it back')
  t.is(run[19].applied[0].transient, 0, 'and is no longer inside one')

  // a user holding the blower off deliberately is not contradicted by the end
  // of an event
  const other = await store.createSession({ name: 'user off' })
  const otherHex = toHex(other.id.key)
  await store.set('currentSession', otherHex)
  await store.set(targetConfigKey(otherHex, 'Pit'), 180)
  await store.set(controlConfigKey(otherHex, 'Pit'), 'off')

  const held = []
  let written = null
  const write2 = (sensorId, ta) => {
    written = ta
    held.push([sensorId, ta])
  }
  const heldControl = new BlowerControl()
  const heldSeen = []
  for (const tc of temps) {
    const sensors = [
      { id: PIT_ID, name: 'Pit', ta: written ?? 180, tl: 40, th: 250, tc, blower: BLOWER_ID }
    ]
    heldSeen.push(await heldControl.apply(store, {
      stoker: {
        sensors,
        blowers: [blowerFlag(sensors)]
      }
    }, write2, clock()))
  }

  t.is(held.length, 1, 'the user off sentinel is written once and never replaced by a feed')
  t.ok(held.every(([, ta]) => {
    return ta === 39
  }), 'only ever the off sentinel is ever written')
  t.is(heldSeen[19].applied.length, 0, 'the poll that ends the transient writes nothing new for a user who asked for off')
})

test('a channel the ledger cannot see is still the app', async (t) => {
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'unrecorded' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(targetConfigKey(hex, 'Pit'), 212)
  await store.set(lidAssistConfigKey(hex, BLOWER_ID), 'assist')

  // the stoker takes writes, the ledger does not record them: this is the only
  // state where the row cannot say the app owns a channel, and without the
  // marker the feed back at the end of the hold would be lost and the firebox
  // would stop for the rest of the cook
  const blind = {
    snapshot: (keyFn) => {
      return store.snapshot(keyFn)
    },
    set: (key, value) => {
      if (blindLedgerFails && key === sentinelConfigKey('Pit')) throw Error('ELEDGER the row was lost')

      return store.set(key, value)
    },
    recordLidTransient: (claims, timestamp) => {
      return store.recordLidTransient(claims, timestamp)
    }
  }
  let blindLedgerFails = true

  const posts = []
  const written = new Map()
  const write = (sensorId, ta) => {
    written.set(sensorId, ta)
    posts.push([sensorId, ta])
  }

  const temps = [212, 212.4, 211.8, 212.1, 212, 211.6, 212.3, 212, 212, 168, 150, 145, 150, 165, 180, 195, 205, 210, 211, 212]
  const control = new BlowerControl()
  const seen = []
  for (const tc of temps) {
    const sensors = [
      { id: PIT_ID, name: 'Pit', ta: written.get(PIT_ID) ?? 180, tl: 40, th: 250, tc, blower: BLOWER_ID }
    ]
    seen.push(await control.apply(blind, {
      stoker: {
        sensors,
        blowers: [blowerFlag(sensors)]
      }
    }, write, clock()))
  }

  t.is(posts.filter(([, ta]) => {
    return ta === 39
  }).length, 1, 'the fall is taken by the stoker')
  t.is(posts.filter(([, ta]) => {
    return ta === feed(212, 250)
  }).length, 1, 'and the feed back is still made at the end of the hold')
  t.ok(seen[9].decisions[0].unrecorded === false, 'the poll that armed is before the row is lost')
  t.ok(seen[10].decisions[0].unrecorded === true, 'the next poll knows the app owns the channel it cannot see')
  t.ok(seen.some((entry) => {
    return entry.errors.some((error) => {
      return error.message.indexOf('could not be recorded') !== -1
    })
  }), 'and the loss of the row is said')
  t.is(await store.get(sentinelConfigKey('Pit')), null, 'the ledger never learned what the app wrote')

  await store.db.close()
})


test('one blower, one hold', async (t) => {
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'two probes' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(lidAssistConfigKey(hex, BLOWER_ID), 'assist')

  const posts = []
  const written = new Map()
  const write = (sensorId, ta) => {
    written.set(sensorId, ta)
    posts.push([sensorId, ta])
  }

  const temps = [212, 212.4, 211.8, 212.1, 212, 211.6, 212.3, 212, 212, 168, 150, 145, 150, 165, 180, 195, 205, 210, 211, 212]
  const control = new BlowerControl()
  const poll = (tc) => {
    const sensors = [
      { id: PIT_ID, name: 'Pit', ta: written.get(PIT_ID) ?? 180, tl: 40, th: 250, tc, blower: BLOWER_ID },
      { id: GRATE_ID, name: 'Grate', ta: written.get(GRATE_ID) ?? 180, tl: 40, th: 250, tc: 150, blower: BLOWER_ID }
    ]

    return {
      stoker: {
        sensors,
        blowers: [blowerFlag(sensors)]
      }
    }
  }
  const seen = []
  const run = async (from, to) => {
    for (let i = from; i < to; i += 1) {
      seen.push(await control.apply(store, poll(temps[i]), write, clock()))
    }
  }

  // walked up to the middle of a hold, which is where a worker gets killed
  await run(0, 13)

  t.is(await store.get(holdConfigKey('Pit')), seen[9].decisions[0].armedAt, 'the hold was recorded when it armed')
  const restart = await new BlowerControl().apply(store, poll(150), write, seen[12].decisions[0].timestamp)
  t.ok(restart.decisions[0].phase === 'armed', 'the fresh worker re-entered the transient it was never in')
  t.ok(restart.decisions.every((claim) => {
    return claim.mode === 'off'
  }), 'the fresh worker holds the whole blower off, not just the probe that fell')
  t.is(restart.decisions[0].transient, 1, 'the falling probe still reports the transient')
  t.is(restart.applied.length, 0, 'the device already sits at the floor, so nothing is written')
  t.is(restart.errors.length, 0, 'and the box is not fed back in the middle of the fall')

  await run(13, temps.length)

  t.ok(seen.slice(0, 9).every((res) => {
    return res.applied.length === 0
  }), 'two steady probes write nothing')
  t.is(posts.filter(([, ta]) => {
    return ta === 39
  }).length, 2, 'the fall writes every probe of that blower under the floor')
  t.ok(posts.every(([, ta]) => {
    return ta === 39 || ta === feed(212, 250) || ta === feed(150, 250)
  }), 'and only ever the hold or a feed back to where that probe was holding')
  t.is(posts.filter(([id]) => {
    return id === GRATE_ID
  }).length, 2, 'the probe that never fell is held off too, then brought back: the firebox runs if ANY probe reads under its target')
  t.is(seen[9].applied.length, 2, 'both probes of the blower are steered off at the arm poll')
  t.ok(seen[9].decisions.every((claim) => {
    return claim.holdBy === 'Pit'
  }), 'every probe of the blower is told the hold hangs on the one that fell')
  t.ok(seen[9].decisions.every((claim) => {
    return claim.assist === true
  }), 'the assist is a blower fact: both probes of that blower are assisted together')

  await store.set(lidAssistConfigKey(hex, BLOWER_ID), 'off')
  const inertControl = new BlowerControl()
  const before = posts.length
  const inertSeen = []
  for (const tc of temps) {
    inertSeen.push(await inertControl.apply(store, poll(tc), write, clock()))
  }
  t.is(posts.length, before, 'a blower the session left off is never written for a fall')
  t.ok(inertSeen[9].decisions.every((claim) => {
    return claim.assist === false
  }), 'leaving the switch off leaves every probe of that blower inert')
  t.ok(inertSeen[9].decisions.some((claim) => {
    return claim.mode === 'auto' && claim.transient === 1
  }), 'and the fall is still reported, with nothing done about it')

  await store.set(lidAssistConfigKey(hex, BLOWER_ID), 'assist')
  const latePosts = []
  const lateWritten = new Map()
  const lateWrite = (sensorId, ta) => {
    lateWritten.set(sensorId, ta)
    latePosts.push([sensorId, ta])
  }
  const lateControl = new BlowerControl()
  const joined = (tc, attached) => {
    const sensors = [
      { id: PIT_ID, name: 'Pit', ta: lateWritten.get(PIT_ID) ?? 180, tl: 40, th: 250, tc, blower: BLOWER_ID },
      { id: GRATE_ID, name: 'Grate', ta: lateWritten.get(GRATE_ID) ?? 180, tl: 40, th: 250, tc: 150, blower: attached ? BLOWER_ID : null }
    ]

    return {
      stoker: {
        sensors,
        blowers: [blowerFlag(sensors)]
      }
    }
  }
  for (let i = 0; i < temps.length; i += 1) {
    await lateControl.apply(store, joined(temps[i], i === temps.length - 1), lateWrite, clock())
  }

  t.ok(posts.some(([id, ta]) => {
    return id === GRATE_ID && ta === feed(150, 250)
  }), 'the co-probe the app wrote is restored, not left pinned at the floor')
  t.is(latePosts.filter(([id]) => {
    return id === GRATE_ID
  }).length, 0, 'a probe that only joins the blower at the closing poll is never written: the app owns no channel of its own to undo')
  t.ok(latePosts.every(([id, ta]) => {
    return id === PIT_ID && (ta === 39 || ta === feed(212, 250))
  }), 'the hold and the restore are only ever for the channel the app already took')

  const dup = await control.apply(store, {
    stoker: {
      sensors: [
        { id: PIT_ID, name: 'Pit', ta: 180, tl: 40, th: 250, tc: 120, blower: BLOWER_ID },
        { id: GRATE_ID, name: 'Pit', ta: 180, tl: 40, th: 250, tc: 210, blower: BLOWER_ID }
      ],
      blowers: [{ id: BLOWER_ID, name: 'Firebox', on: 1 }]
    }
  }, write, clock())

  t.is(dup.errors.length, 1, 'a poll reporting one name for two probes is said')
  t.ok(dup.errors[0].message.indexOf('more than one probe') !== -1, 'and says why nothing happened')
  t.is(dup.applied.length, 0, 'nothing is steered for it: one name owns one sentinel row')
  t.is(posts.length, before, 'and nothing was written for it')
})

test('what the stoker reports the blower did has to follow from its own report', async (t) => {
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'diagnostics' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(lidAssistConfigKey(hex, BLOWER_ID), 'assist')
  await store.set(targetConfigKey(hex, 'Pit'), 180)
  await store.set(targetConfigKey(hex, 'Grate'), 180)
  await store.set(controlConfigKey(hex, 'Pit'), 'off')
  await store.set(controlConfigKey(hex, 'Grate'), 'on')

  const posts = []
  const write = (sensorId, ta) => {
    posts.push([sensorId, ta])
  }

  // the name row is written once per change, so the write is counted rather than
  // inferred from the row reading back the same name
  const nameWrites = []
  const counted = {
    snapshot: (keyFn) => {
      return store.snapshot(keyFn)
    },
    set: (key, value) => {
      if (key.indexOf(BLOWER_NAME_CONFIG_PREFIX) === 0) nameWrites.push(value)

      return store.set(key, value)
    },
    recordLidTransient: (claims, timestamp, sessionKey) => {
      return store.recordLidTransient(claims, timestamp, sessionKey)
    }
  }

  const held = (on) => {
    return {
      stoker: {
        sensors: [
          { id: PIT_ID, name: 'Pit', ta: 39, tl: 40, th: 250, tc: 150, blower: BLOWER_ID }
        ],
        blowers: [{ id: BLOWER_ID, name: 'Firebox', on: on }]
      }
    }
  }

  const control = new BlowerControl()
  let res = await control.apply(counted, held(1), write, clock())
  t.is(posts.length, 1, 'the app takes the channel, so the row exists from the next poll on')
  t.is(res.errors.length, 0, 'the poll the write is made on is not accused: its blower flag and its targets are both from before the write')

  res = await control.apply(counted, held(1), write, clock())
  t.is(res.errors.length, 1, 'a blower reported running while every probe set to it sits over its target is said')
  t.is(res.errors[0].blowerId, BLOWER_ID, 'the disagreement is attributed to the blower')
  t.ok(res.errors[0].message.indexOf('is reported running') !== -1, 'and says which way it disagrees')
  t.ok(res.errors[0].message.indexOf('Pit at 150 against its 39') !== -1, 'and quotes the report it judged')

  res = await control.apply(counted, held(1), write, clock())
  t.is(res.errors.length, 0, 'the same disagreement is not said every poll')

  res = await control.apply(counted, held(0), write, clock())
  t.is(res.errors.length, 0, 'a stoker that agrees with itself says nothing')

  res = await control.apply(counted, held(1), write, clock())
  t.is(res.errors.length, 1, 'and a stoker that changes its mind is said again')

  const fed = (on) => {
    return {
      stoker: {
        sensors: [
          { id: GRATE_ID, name: 'Grate', ta: feed(180, 250), tl: 40, th: 250, tc: 176, blower: BLOWER_ID }
        ],
        blowers: [{ id: BLOWER_ID, name: 'Firebox', on: on }]
      }
    }
  }
  res = await control.apply(counted, fed(1), write, clock())
  t.ok(res.applied.some((entry) => {
    return entry.blowerId === BLOWER_ID && entry.ta === feed(180, 250)
  }), 'the fed probe is written through the same channel the check reads')

  res = await control.apply(counted, fed(0), write, clock())
  t.ok(res.errors.some((error) => {
    return error.message.indexOf('is reported idle') !== -1
  }), 'a firebox reported idle while a probe reads under the target it was fed is said too')

  res = await control.apply(counted, fed(1), write, clock())
  t.is(res.errors.length, 0, 'a stoker that agrees with itself clears the disagreement')

  t.is(nameWrites.length, 1, 'the name the stoker calls the blower is recorded once across all these polls')
  t.is(await store.get(blowerNameConfigKey(BLOWER_ID)), 'Firebox', 'and the row carries it')

  // a probe reporting no reading cannot be accused of holding the firebox running:
  // `null` is not a temperature, and the grill is idle in this state
  const blind = {
    stoker: {
      sensors: [
        { id: PIT_ID, name: 'Pit', ta: 39, tl: 40, th: 250, tc: null, blower: BLOWER_ID }
      ],
      blowers: [{ id: BLOWER_ID, name: 'Firebox', on: 0 }]
    }
  }
  res = await control.apply(counted, blind, write, clock())
  t.is(res.errors.length, 0, 'a probe reading nothing against the floor the app wrote does not accuse the blower it sits under')
  t.is(posts.length, 2, 'and it is not steered again either')

  // one probe the message can quote and one that reports no target: what the
  // disclosure says is the readings it judged plus the probe that has none,
  // never `at null`
  const half = {
    stoker: {
      sensors: [
        { id: PIT_ID, name: 'Pit', ta: 39, tl: 40, th: 250, tc: 150, blower: BLOWER_ID },
        { id: GRATE_ID, name: 'Grate', ta: null, tl: 40, th: 250, tc: 176, blower: BLOWER_ID }
      ],
      blowers: [{ id: BLOWER_ID, name: 'Firebox', on: 1 }]
    }
  }
  res = await control.apply(counted, half, write, clock())
  const quoted = res.errors.find((error) => {
    return error.message.indexOf('is reported') !== -1
  })
  t.ok(quoted !== undefined, 'the blower reported running while the probe it can quote sits over its target is still said even with a second probe of it')
  t.is(res.errors.filter((error) => {
    return error.message.indexOf('is reported') !== -1
  }).length, 1, 'and the blower is accused once, not once per probe of it')
  t.ok(quoted.message.indexOf('Pit at 150 against its 39') !== -1, 'and quotes the reading it judged')
  t.ok(quoted.message.indexOf('Grate report no reading or no target') !== -1, 'and names the probe that had none to judge')
  t.is(posts.length, 3, 'the probe the poll reports at no target of its own is steered again: the row the app owns does not drift')

  const points = await store.getSessionDatapoints(session.id)
  const transient = points.filter((p) => {
    return p.name.indexOf(LID_TRANSIENT_FIELD_PREFIX) === 0
  })
  t.is(transient.length, 11, 'one transient point per blower-assisted probe of every poll applied here')
  t.ok(transient.every((p) => {
    return p.tempCurrent === 0
  }), 'and every one of them reads closed, since none of these polls armed')

  // a blower the app never took a channel of is the device's own to target, so the
  // app says nothing about it even when the poll disagrees with itself
  const unsteered = await store.createSession({ name: 'nothing taken' })
  const unsteeredHex = toHex(unsteered.id.key)
  await store.set('currentSession', unsteeredHex)
  const stray = {
    stoker: {
      sensors: [
        { id: AMBIENT_ID, name: 'Stray', ta: 180, tl: 40, th: 250, tc: 150, blower: BLOWER_ID }
      ],
      blowers: [{ id: BLOWER_ID, name: 'Firebox', on: 0 }]
    }
  }
  const before = posts.length
  res = await control.apply(counted, stray, write, clock())
  t.is(res.errors.length, 0, 'a blower no probe of it has ever been written for is not claimed about')
  t.is(posts.length, before, 'and nothing is steered for it')

  const strayPoints = await store.getSessionDatapoints(unsteered.id)
  t.is(strayPoints.filter((p) => {
    return p.name.indexOf(LID_TRANSIENT_FIELD_PREFIX) === 0
  }).length, 1, 'the transient that poll decided is recorded against the session it was decided for')

  await store.db.close()
})

