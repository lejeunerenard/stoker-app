import test from 'tape'
import tmpDir from 'test-tmp'
import { Store, toHex } from '../workers/store/index.mjs'
import { BlowerControl } from '../workers/blower-control.mjs'
import Stoker from '../workers/stoker.js'
import StokerII from 'mock-rocks-bbq-stokerii'
import {
  targetConfigKey,
  controlConfigKey,
  lidAssistConfigKey,
  lidProbeConfigKey,
  holdConfigKey,
  sentinelConfigKey,
  LID_TRANSIENT_FIELD_PREFIX
} from '../field-names.mjs'

const PIT_ID = '5D000012BCE31030'
const BRICKET_ID = '5444444444444444'
const BLOWER_ID = '500000002BEE5C3A'

// the two probes of one grill as the poll sees them: `Pit` is the air the
// blower controls, `Bricket` a meat probe that reports no blower at all. The
// lid reference is configured per assisted blower by probe name, so the
// meat probe needs no blower assigned to it and owns no channel: only the
// probe reporting a blower is ever written
const pair = (pit, bricket, ta) => {
  return {
    stoker: {
      sensors: [
        { id: PIT_ID, name: 'Pit', ta, tl: 40, th: 250, tc: pit, blower: BLOWER_ID },
        { id: BRICKET_ID, name: 'Bricket', ta: null, tl: null, th: null, tc: bricket, blower: null }
      ],
      blowers: [{ id: BLOWER_ID, name: 'Firebox', on: pit < ta ? 1 : 0 }]
    }
  }
}

// the same grill with the poll that carries no bricket at all: a configured
// reference the poll cannot be found for is said once and judged without
const alone = (pit, ta) => {
  return {
    stoker: {
      sensors: [
        { id: PIT_ID, name: 'Pit', ta, tl: 40, th: 250, tc: pit, blower: BLOWER_ID }
      ],
      blowers: [{ id: BLOWER_ID, name: 'Firebox', on: pit < ta ? 1 : 0 }]
    }
  }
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

// the bricket holding at about a hundred and sixty all through the box's
// fall: this is the fact that separates an open lid from the box cooling
// with its food, and its own jitter is what makes a steady stretch of
// readings show up on its own
const steady = []
for (let i = 0; i < 8; i += 1) steady.push(160 + (i % 2 ? 0.4 : -0.4))

// the box holding at two hundred and twelve, an open lid taking fifty
// degrees off the air, the recovery, the box settling back
const LID = [
  212, 212.4, 211.8, 212.1, 212, 212.1, 212, 212,
  168, 150, 145, 150, 165, 180, 195, 205, 210, 210, 210
]

// the same plunge of the air probe with a bricket that plunges with it from
// the poll it starts: the food moved, so the app has nothing to do about
// the blower either way
const MOVED = LID.map((tc, i) => {
  return i < 9 ? 160 : tc - 52
})

// a box closing down two degrees a minute, which is not a lid on either
// heuristic
const COOL = []
for (let i = 0; i < 20; i += 1) COOL.push(212 - i * 2)

// `apply` is handed the wall clock of the poll it is handling, which is what
// the policy judges rates by
let stamp = 0
const clock = () => {
  stamp += 30 * 1000

  return stamp
}

// the bricket reading for a poll index: its steady jitter through the steady
// stretch and holding there after, wherever a series runs longer
const at = (i) => {
  return steady[Math.min(i, steady.length - 1)]
}

test('the hold needs the food of a probe with no blower', async (t) => {
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'reference' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(targetConfigKey(hex, 'Pit'), 180)
  await store.set(controlConfigKey(hex, 'Pit'), 'auto')
  await store.set(lidAssistConfigKey(hex, BLOWER_ID), 'assist')
  await store.set(lidProbeConfigKey(hex, BLOWER_ID), 'Bricket')

  const control = new BlowerControl()
  let deviceTa = 180
  const posts = []
  const write = (sensorId, ta) => {
    deviceTa = ta
    posts.push([sensorId, ta])
  }
  const seen = []
  for (let i = 0; i < LID.length; i += 1) {
    seen.push(await control.apply(store, pair(LID[i], at(i), deviceTa), write, clock()))
  }

  t.ok(posts.every(([id]) => id === PIT_ID), 'only the probe reporting the blower was ever written: the reference owns no channel')
  t.is(posts.length, 2, 'the hold is a fall and a feed back')
  t.is(posts[0][1], 39, 'the fall writes under the probe floor')
  t.ok(posts[1][1] > 180 && posts[1][1] <= 250, 'the feed back sits over the session target inside the window')
  t.deepEqual(spans(seen.map((res) => {
    return res.decisions[0]
  })), [[8, 17]], 'the fall the food stood in for holds from the plunge to the stall')
  t.is(seen[8].applied[0].mode, 'off', 'the plunge poll is steered off')
  t.is(seen[8].applied[0].transient, 1, 'and said to be for the transient')
  t.is(seen[10].decisions.length, 1, 'the reference is read for the poll but owns no decision of its own: it steers nothing')
  t.ok(seen.every((res) => {
    return res.errors.length === 0
  }), 'nothing failed and nothing was said about the reference')
  t.is(await store.get(sentinelConfigKey('Bricket')), null, 'the ledger never learns the app wrote for the meat probe: it wrote nothing')
  t.is(await store.get(holdConfigKey('Bricket')), null, 'and no hold is recorded against it, the hold hangs on the falling probe')

  await store.db.close()
})

test('a cooling curve does not hold even with an assisted reference', async (t) => {
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'cooling' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(targetConfigKey(hex, 'Pit'), 150)
  await store.set(lidAssistConfigKey(hex, BLOWER_ID), 'assist')
  await store.set(lidProbeConfigKey(hex, BLOWER_ID), 'Bricket')

  const control = new BlowerControl()
  const posts = []
  const seen = []
  for (let i = 0; i < COOL.length; i += 1) {
    seen.push(await control.apply(store, pair(COOL[i], at(i), 150), (sensorId, ta) => {
      posts.push([sensorId, ta])
    }, clock()))
  }

  t.ok(posts.length === 0, 'two degrees a minute never writes, whatever the food says')
  t.deepEqual(spans(seen.map((res) => {
    return res.decisions[0]
  })), [], 'and no transient is ever said')
  t.ok(seen.every((res) => {
    return res.errors.length === 0
  }), 'a steady reference next to a slowly cooling box says nothing')

  await store.db.close()
})

test('the fall that comes with its food is not a lid', async (t) => {
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'moved' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(targetConfigKey(hex, 'Pit'), 180)
  await store.set(lidAssistConfigKey(hex, BLOWER_ID), 'assist')
  await store.set(lidProbeConfigKey(hex, BLOWER_ID), 'Bricket')

  const control = new BlowerControl()
  const posts = []
  const seen = []
  for (let i = 0; i < LID.length; i += 1) {
    const bricket = i < 8 ? 160 : LID[i] - 52
    seen.push(await control.apply(store, pair(LID[i], bricket, 180), (sensorId, ta) => {
      posts.push([sensorId, ta])
    }, clock()))
  }

  t.ok(posts.length === 0, 'the app writes nothing for a probe of the blower it can share a fall with')
  t.deepEqual(spans(seen.map((res) => {
    return res.decisions[0]
  })), [], 'the fall of the air with the fall of its food never arms')
  t.ok(seen[10].decisions[0].transient === 0 && seen[10].decisions[0].mode === 'auto', 'the plunge poll is neither held nor claimed')
  t.ok(seen.every((res) => {
    return res.errors.length === 0
  }), 'a moved bricket is not a failure, it is the reason not to act')

  await store.db.close()
})

test('no reference keeps the single-probe heuristic', async (t) => {
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'unreferenced' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(targetConfigKey(hex, 'Pit'), 180)
  await store.set(lidAssistConfigKey(hex, BLOWER_ID), 'assist')

  const control = new BlowerControl()
  let deviceTa = 180
  const posts = []
  const write = (sensorId, ta) => {
    deviceTa = ta
    posts.push([sensorId, ta])
  }
  const seen = []
  for (let i = 0; i < LID.length; i += 1) {
    seen.push(await control.apply(store, pair(LID[i], at(i), deviceTa), write, clock()))
  }

  t.is(posts.length, 2, 'the fall and the feed back happen on the air probe alone')
  t.is(posts[0][1], 39, 'the fall writes under the probe floor')
  t.ok(posts[1][1] > 180 && posts[1][1] <= 250, 'the feed back sits over the session target inside the window')
  t.deepEqual(spans(seen.map((res) => {
    return res.decisions[0]
  })), [[8, 17]], 'the same fall the food stood in for, held the same way')
  t.is(seen[8].applied[0].mode, 'off', 'the plunge poll is steered off')
  t.ok(seen.every((res) => {
    return res.errors.length === 0
  }), 'an assist with no reference is a working switch, not a misconfiguration')

  await store.db.close()
})

test('a configured reference the poll misses is said once', async (t) => {
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'missing' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(targetConfigKey(hex, 'Pit'), 180)
  await store.set(lidAssistConfigKey(hex, BLOWER_ID), 'assist')
  await store.set(lidProbeConfigKey(hex, BLOWER_ID), 'Bricket')

  const control = new BlowerControl()
  let deviceTa = 180
  const posts = []
  const write = (sensorId, ta) => {
    deviceTa = ta
    posts.push([sensorId, ta])
  }
  const seen = []
  for (let i = 0; i < LID.length; i += 1) {
    seen.push(await control.apply(store, alone(LID[i], deviceTa), write, clock()))
  }

  t.is(seen[0].errors.length, 1, 'the first poll says the configured probe is not in the poll')
  t.ok(seen[0].errors[0].message.indexOf('is the lid reference') !== -1, 'the message names the reference row that is not satisfied')
  t.ok(seen[0].errors[0].message.indexOf('judged on the air probe alone') !== -1, 'and says what happens instead of doing nothing')
  t.ok(seen.slice(1).every((res) => {
    return res.errors.length === 0
  }), 'the same miss is not said every poll')
  t.is(posts.length, 2, 'the fall still holds on the air probe alone rather than the assist doing nothing')
  t.is(posts[0][1], 39, 'the fall writes under the probe floor')
  t.ok(seen[8].applied[0].mode === 'off' && seen[8].applied[0].transient === 1, 'and the plunge poll is steered off for the transient')

  await store.db.close()
})

test('a self-referenced probe is said once and dropped', async (t) => {
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'selfish' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(targetConfigKey(hex, 'Pit'), 180)
  await store.set(lidAssistConfigKey(hex, BLOWER_ID), 'assist')
  await store.set(lidProbeConfigKey(hex, BLOWER_ID), 'Pit')

  const control = new BlowerControl()
  let deviceTa = 180
  const posts = []
  const write = (sensorId, ta) => {
    deviceTa = ta
    posts.push([sensorId, ta])
  }
  const seen = []
  for (let i = 0; i < LID.length; i += 1) {
    seen.push(await control.apply(store, pair(LID[i], at(i), deviceTa), write, clock()))
  }

  t.is(seen[0].errors.length, 1, 'the first poll says the row compares the fall to itself')
  t.ok(seen[0].errors[0].message.indexOf('its own lid reference') !== -1, 'the message says which row is self-referential')
  t.ok(seen[0].errors[0].message.indexOf('judged on the air probe alone') !== -1, 'and says the row was dropped, not honored')
  t.ok(seen.slice(1).every((res) => {
    return res.errors.length === 0
  }), 'the same self-reference is not said every poll')
  t.is(posts.length, 2, 'the fall still holds on the air probe alone')
  t.is(posts[0][1], 39, 'the fall writes under the probe floor')

  await store.db.close()
})

test('the reference over a real stoker and device', async (t) => {
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'e2e reference' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(targetConfigKey(hex, 'Pit'), 180)
  await store.set(lidAssistConfigKey(hex, BLOWER_ID), 'assist')
  await store.set(lidProbeConfigKey(hex, BLOWER_ID), 'Bricket')

  // the grill the poll reports: the bricket is a meat probe assigned to nothing
  const device = new StokerII([
    { id: PIT_ID, name: 'Pit', target: 180, low: 40, high: 250, blower: BLOWER_ID, current: { type: 'fixed', value: 212 } },
    { id: BRICKET_ID, name: 'Bricket', target: 175, low: 40, high: 250, blower: null, current: { type: 'fixed', value: 160 } }
  ], [
    { id: BLOWER_ID, name: 'Firebox' }
  ])
  const server = device.listen(3444, '127.0.0.1')
  await new Promise((bound) => {
    server.once('listening', bound)
  })

  const stoker = new Stoker('127.0.0.1:3444', 60 * 1000)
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

  const control = new BlowerControl()
  const writes = []
  const steer = (sensorId, ta) => {
    writes.push([sensorId, ta])

    return stoker.setTarget(sensorId, ta)
  }

  const pit = device.sensors[0]
  const bricket = device.sensors[1]
  const run = async (from, to) => {
    for (let i = from; i < to; i += 1) {
      pit.current = { type: 'fixed', value: LID[i] }
      bricket.current = { type: 'fixed', value: at(i) }
      await stoker.getData()
      await control.apply(store, polls[polls.length - 1], steer, clock())
    }
  }

  await run(0, LID.length)
  await stoker.getData()

  t.is(writes.length, 2, 'the hold and the feed back are the only writes')
  t.ok(writes.every((entry) => {
    return entry[0] === PIT_ID
  }), 'both are the probe that reports the blower: the bricket owns no channel')
  t.is(forms[0]['ta' + PIT_ID], 39, 'the stoker was told the floor for the fall')
  t.ok(forms[1]['ta' + PIT_ID] > 180 && forms[1]['ta' + PIT_ID] <= 250, 'and the feed back over the session target inside the window')
  t.ok(forms.every((form) => {
    return Object.keys(form).indexOf('ta' + BRICKET_ID) === -1
  }), 'the stoker was never told a target for the meat probe')
  t.ok(polls.slice(9, 19).every((data) => {
    return data.stoker.blowers[0].on === 0
  }), 'the device itself stops the firebox through the whole hold')
  t.is(polls[LID.length].stoker.blowers[0].on, 1, 'and the firebox runs again once the box came back')
  t.is(polls[0].stoker.sensors[1].blower, null, 'the reference probe reports no blower at all: the assignment was never asked for')
  t.is(await store.get(holdConfigKey('Pit')), null, 'the hold row was cleared once the transient was over')

  const points = await store.getSessionDatapoints(session.id)
  t.ok(points.filter((p) => {
    return p.name.indexOf(LID_TRANSIENT_FIELD_PREFIX) === 0
  }).every((p) => {
    return p.name.indexOf(`${LID_TRANSIENT_FIELD_PREFIX}Pit`) === 0
  }), 'the transient series is only ever for the steered probe: the food reference draws nothing')

  t.is(failed.length, 0, 'the stoker took every write')

  stoker.close()
  device.close()

  await store.db.close()
})


