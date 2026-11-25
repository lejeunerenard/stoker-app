import test from 'tape'
import tmpDir from 'test-tmp'
import http from 'node:http'
import { Store, toHex } from '../workers/store/index.mjs'
import { applyBlowerModes, blowerSentinel, MIN_TARGET, ON_MARGIN } from '../workers/blower-mode.mjs'
import Stoker from '../workers/stoker.js'
import {
  targetConfigKey,
  blowerModeConfigKey,
  blowerSentinelConfigKey,
  BLOWER_FIELD_PREFIX,
  STOKER_TARGET_FIELD_PREFIX,
  BLOWER_MODES
} from '../field-names.mjs'
import StokerII from 'mock-rocks-bbq-stokerii'

const FIREBOX = '500000002BEE5C3A'
const AUX = '500000002BEE5C3B'

const SENSORS = [
  {
    id: '5A00000000000001',
    name: 'Pit_Probe',
    target: 225,
    low: 32,
    high: 250,
    blower: FIREBOX,
    current: { type: 'fixed', value: 210 }
  },
  {
    id: '5A00000000000002',
    name: 'Ambient',
    target: 200,
    low: 32,
    high: 250,
    blower: FIREBOX,
    current: { type: 'fixed', value: 40 }
  },
  {
    id: '5B00000000000001',
    name: 'Grill_Probe',
    target: 165,
    low: 32,
    high: 250,
    blower: AUX,
    current: { type: 'fixed', value: 120 }
  },
  {
    id: '5B00000000000002',
    name: 'Smoke_Probe',
    target: 140,
    low: 32,
    high: 250,
    blower: AUX,
    current: { type: 'fixed', value: 60 }
  },
  {
    id: '5C00000000000001',
    name: 'Meat_Probe',
    target: 165,
    low: 32,
    high: 250,
    current: { type: 'fixed', value: 73 }
  }
]

const BLOWERS = [
  { id: FIREBOX, name: 'Firebox' },
  { id: AUX, name: 'Aux' }
]

const FLOOR = MIN_TARGET - 1
const FEED = 250

function sensorOf (report, name) {
  return report.stoker.sensors.find((sensor) => sensor.name === name)
}

function blowerOf (report, id) {
  return report.stoker.blowers.find((blower) => blower.id === id)
}

function written (posts) {
  return posts.map((form) => Object.keys(form).map((key) => key.slice(2)))
}

const FIRE_PROBES = ['5A00000000000001', '5A00000000000002']
const AUX_PROBES = ['5B00000000000001', '5B00000000000002']

function stubborn (port) {
  let taken = 0

  const server = http.createServer((request, response) => {
    request.on('data', () => {})
    request.on('end', () => {
      taken += 1
      response.statusCode = 200
      response.end('the stoker shook its head')
    })
  })

  server.listen(port, '127.0.0.1')

  return {
    taken: () => taken,
    close: () => server.close()
  }
}

test('blower mode - off writes every probe of that blower', async (t) => {
  const device = await grill(3401)
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'off' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)

  const modes = new Map()
  let at = 1000

  const first = await device.poll()
  t.is(blowerOf(first, FIREBOX).on, 1, 'the device runs a blower while any probe assigned to it reads under its ta')
  await store.recordStoker(first, at, null)
  t.is(device.posts.length, 0, 'a grill nobody switched gets no write at all: default auto is silent')
  t.deepEqual(device.posts, [], 'and no POST reached the handler')

  await store.set(blowerModeConfigKey(FIREBOX), 'off')
  modes.set(FIREBOX, 'off')

  const steered = await applyBlowerModes(store, device.stoker, modes, first)
  t.deepEqual(steered.applied.map((entry) => entry.name), ['Pit_Probe', 'Ambient'], 'the off switch writes both probes of that blower: the device runs on ANY probe assigned to it')
  t.deepEqual(steered.applied.map((entry) => entry.sentinel), [FLOOR, FLOOR], 'each write sits one under the probe floor: no reading can satisfy tc < ta')
  t.is(device.posts.length, 1, 'the mock handler took exactly one POST')
  t.deepEqual(written(device.posts).map((fields) => fields.length), [2], 'that one POST sets both probes at once: the form takes every field together')
  t.deepEqual(written(device.posts).flat().sort(), FIRE_PROBES.slice().sort(), 'the probes written are exactly the two of that blower: none of the other blower')

  const held = await device.poll()
  at += 5000
  await store.recordStoker(held, at, null)
  t.is(blowerOf(held, FIREBOX).on, 0, 'the derived flag follows the switch on the very next report')
  t.is(sensorOf(held, 'Pit_Probe').ta, FLOOR, 'the floor sentinel is what the device reports back')
  t.is(sensorOf(held, 'Ambient').ta, FLOOR, 'and both probes of the blower carry it')
  t.is(blowerOf(held, AUX).on, 1, 'the other blower keeps running: its own probes were never written')
  t.is(sensorOf(held, 'Grill_Probe').ta, 165, 'at its own target')

  const points = await store.getSessionDatapoints(session.id)
  const flag = points.filter((point) => point.name === `${BLOWER_FIELD_PREFIX}${FIREBOX}`)
  const steeredTarget = points.filter((point) => point.name === `${STOKER_TARGET_FIELD_PREFIX}Pit_Probe`)
  t.deepEqual(flag.map((point) => point.tempCurrent), [1, 0], 'the blower flag series follows the switch, both states recorded')
  t.deepEqual(steeredTarget.map((point) => point.tempCurrent), [225, FLOOR], 'the stoker-target series is the device ta: it steps to the sentinel while steered')
  t.is(points.filter((point) => /blower-(mode|sentinel):/.test(point.name)).length, 0, 'neither blower row ever reaches the series namespace: no phantom stats or chart row')

  t.is(await store.getSentinel('Pit_Probe'), FLOOR, 'the sentinel row says the app wrote that probe')
  t.is(await store.getSentinel('Grill_Probe'), null, 'a probe the app never wrote has no row: absent is not zero')

  const again = await applyBlowerModes(store, device.stoker, modes, held)
  t.is(again.applied.length, 0, 'the next poll at the same switch posts nothing: the row is what unchanged is judged against')
  t.is(device.posts.length, 1, 'still exactly one POST on the handler: a steered grill is not hammered every poll')

  const rows = await store.configRows('blower-sentinel:')
  t.deepEqual(rows.map((row) => row.key).sort(), [blowerSentinelConfigKey('Ambient'), blowerSentinelConfigKey('Pit_Probe')], 'the rows are keyed by probe name and bounded by the sentinel prefix')

  await store.db.close()
  device.close()
  t.end()
})

test('blower mode - on feeds only its own blower', async (t) => {
  const device = grill(3402)
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'on' })
  await store.set('currentSession', toHex(session.id.key))

  const modes = new Map([[AUX, 'on']])
  await store.set(blowerModeConfigKey(AUX), 'on')

  const first = await device.poll()
  t.is(blowerSentinel('on', sensorOf(first, 'Grill_Probe'), null), FEED, 'the on sentinel is the probe high limit: finite, capped, inside the window')
  const steered = await applyBlowerModes(store, device.stoker, modes, first)
  t.deepEqual(steered.applied.map((entry) => entry.name), ['Grill_Probe', 'Smoke_Probe'], 'both probes of the switched blower are fed')
  t.deepEqual(steered.applied.map((entry) => entry.sentinel), [FEED, FEED], 'each is fed the probe high limit')
  t.deepEqual(written(device.posts).flat().sort(), AUX_PROBES.slice().sort(), 'steering one blower never writes the other probes')

  const held = await device.poll()
  t.is(blowerOf(held, AUX).on, 1, 'the derived flag follows the switch')
  t.is(sensorOf(held, 'Grill_Probe').ta, FEED, 'and the device took the feed inside its own window')
  t.is(blowerOf(held, FIREBOX).on, 1, 'the unswitched blower is unmoved')
  t.is(sensorOf(held, 'Pit_Probe').ta, 225, 'at its own target: a switch on one blower is not a switch on the grill')

  t.is(await store.getSentinel('Grill_Probe'), FEED, 'the fed probe carries its row')
  t.is(await store.getSentinel('Pit_Probe'), null, 'the unswitched blower probe carries none')

  await store.db.close()
  device.close()
  t.end()
})

test('blower mode - each blower follows its own switch', async (t) => {
  const device = grill(3403)
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'both' })
  await store.set('currentSession', toHex(session.id.key))

  const modes = new Map([[FIREBOX, 'off'], [AUX, 'on']])
  await store.set(blowerModeConfigKey(FIREBOX), 'off')
  await store.set(blowerModeConfigKey(AUX), 'on')

  const first = await device.poll()
  const steered = await applyBlowerModes(store, device.stoker, modes, first)
  t.is(steered.applied.length, 4, 'both blowers are steered, every probe of each')
  t.is(device.posts.length, 1, 'one POST carries every changed probe of both blowers')
  t.deepEqual(written(device.posts).flat().sort(), [...FIRE_PROBES, ...AUX_PROBES].sort(), 'the writes are exactly the four probes of the two switched blowers')
  t.is(written(device.posts).flat().filter((id) => id === '5C00000000000001').length, 0, 'the probe with no blower is never a channel: it is never written')

  const held = await device.poll()
  t.is(blowerOf(held, FIREBOX).on, 0, 'the switched-off blower is still')
  t.is(blowerOf(held, AUX).on, 1, 'and the switched-on blower runs: the same poll, the opposite faces')
  t.is(sensorOf(held, 'Meat_Probe').ta, 165, 'the unassigned probe keeps its own target')

  await store.db.close()
  device.close()
  t.end()
})

test('blower mode - auto hands the channel back at the cook target', async (t) => {
  const device = grill(3404)
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'restore' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)

  const modes = new Map([[FIREBOX, 'off']])
  await store.set(blowerModeConfigKey(FIREBOX), 'off')

  const first = await device.poll()
  await applyBlowerModes(store, device.stoker, modes, first)
  t.is(device.posts.length, 1, 'the blower was held off, every probe of it written by one POST')

  const held = await device.poll()
  t.is(blowerOf(held, FIREBOX).on, 0, 'and still')

  await store.set(targetConfigKey(hex, 'Pit_Probe'), 165)
  await store.set(targetConfigKey(hex, 'Ambient'), 140)
  await store.set(blowerModeConfigKey(FIREBOX), 'auto')
  modes.set(FIREBOX, 'auto')

  const restored = await applyBlowerModes(store, device.stoker, modes, held)
  t.deepEqual(restored.applied.map((entry) => entry.name), ['Pit_Probe', 'Ambient'], 'restore posts, it does not just stop')
  t.deepEqual(restored.applied.map((entry) => entry.sentinel), [165, 140], 'the channel is handed back at the value the cook typed into Target')
  t.is(device.posts.length, 2, 'one more POST reached the handler, carrying both probes again')

  const back = await device.poll()
  t.is(sensorOf(back, 'Pit_Probe').ta, 165, 'the device reports the target back')
  t.is(sensorOf(back, 'Ambient').ta, 140, 'for every probe of that blower')
  t.is(blowerOf(back, FIREBOX).on, 1, 'the blower runs again: the device feeds toward the target it was handed')

  t.is(await store.getSentinel('Pit_Probe'), 165, 'the row carries the target, not the floor: the app no longer owns a sentinel there')
  t.is(await store.getSentinel('Grill_Probe'), null, 'the blower nobody switched still has no row')

  const idle = await applyBlowerModes(store, device.stoker, modes, back)
  t.is(idle.applied.length, 0, 'a restored auto sitting at its target never POSTs again')
  t.is(device.posts.length, 2, 'no extra write on the handler')

  await store.db.close()
  device.close()
  t.end()
})

test('blower mode - auto invents no number', async (t) => {
  const device = grill(3405)
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'no target' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)

  const modes = new Map([[FIREBOX, 'auto']])
  await store.set(blowerModeConfigKey(FIREBOX), 'auto')

  const first = await device.poll()
  await store.set(targetConfigKey(hex, 'Pit_Probe'), 165)
  const steered = await applyBlowerModes(store, device.stoker, modes, first)
  t.deepEqual(steered.applied.map((entry) => entry.name), ['Pit_Probe'], 'only the probe with a saved target is steered')
  t.is(steered.applied[0].sentinel, 165, 'and the sentinel is that target')
  t.is(blowerSentinel('auto', sensorOf(first, 'Ambient'), null), null, 'auto with no saved target posts nothing: no number is invented')
  t.is(device.posts.length, 1, 'one POST on the handler')

  const held = await device.poll()
  t.is(sensorOf(held, 'Pit_Probe').ta, 165, 'the steered probe took the target')
  t.is(sensorOf(held, 'Ambient').ta, 200, 'the other keeps whatever the device has for it')
  t.is(await store.getSentinel('Ambient'), null, 'and owns no row')

  await store.db.close()
  device.close()
  t.end()
})

test('blower mode - a watching auto follows a target edit', async (t) => {
  const device = grill(3406)
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'follow' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)

  const modes = new Map([[FIREBOX, 'auto']])
  await store.set(blowerModeConfigKey(FIREBOX), 'auto')
  await store.set(targetConfigKey(hex, 'Pit_Probe'), 165)

  const first = await device.poll()
  await applyBlowerModes(store, device.stoker, modes, first)
  t.is(device.posts.length, 1, 'the auto posts the saved target once')

  const held = await device.poll()
  const idle = await applyBlowerModes(store, device.stoker, modes, held)
  t.is(idle.applied.length, 0, 'an auto already at its target writes nothing')
  t.is(device.posts.length, 1, 'no re-POST while nothing changed')

  await store.set(targetConfigKey(hex, 'Pit_Probe'), 180)
  const followed = await applyBlowerModes(store, device.stoker, modes, held)
  t.deepEqual(followed.applied, [{ name: 'Pit_Probe', sentinel: 180 }], 'editing Target moves ta: one POST on a watching auto')
  t.is(device.posts.length, 2, 'exactly one more POST on the handler')

  const moved = await device.poll()
  t.is(sensorOf(moved, 'Pit_Probe').ta, 180, 'the device reports the edited target back')
  t.is(await store.getSentinel('Pit_Probe'), 180, 'and the row carries it')

  await store.db.close()
  device.close()
  t.end()
})

test('blower mode - a fresh session seeds the steered face it is handed', async (t) => {
  const device = grill(3407)
  const store = new Store({ path: await tmpDir(t) })
  const first = await store.createSession({ name: 'steered' })
  const hex = toHex(first.id.key)
  await store.set('currentSession', hex)

  const modes = new Map([[FIREBOX, 'off']])
  await store.set(blowerModeConfigKey(FIREBOX), 'off')

  const opened = await device.poll()
  await applyBlowerModes(store, device.stoker, modes, opened)

  const held = await device.poll()
  t.is(sensorOf(held, 'Pit_Probe').ta, FLOOR, 'the box is held off when the new cook starts')

  const second = await store.createSession({ name: 'new cook' })
  const secondHex = toHex(second.id.key)
  await store.set('currentSession', secondHex)
  const seeded = await store.seedTargets(held)
  t.is(seeded, SENSORS.length, 'every probe the poll reports is seeded, fake value and all: seeding is untouched by this feature')
  t.is(await store.get(targetConfigKey(secondHex, 'Pit_Probe')), FLOOR, 'the seed is what the stoker reports: the app does not invent the cook target')
  t.is(await store.getSentinel('Pit_Probe'), FLOOR, 'the sentinel row survives the session switch: it is a fact about the box')

  await store.set(targetConfigKey(secondHex, 'Pit_Probe'), 165)
  await store.set(blowerModeConfigKey(FIREBOX), 'auto')
  modes.set(FIREBOX, 'auto')

  const fixed = await applyBlowerModes(store, device.stoker, modes, held)
  t.deepEqual(fixed.applied, [{ name: 'Pit_Probe', sentinel: 165 }], 'the edited target moves ta: one POST, which is the whole fix')
  t.deepEqual(written(device.posts.slice(1)).flat(), [FIRE_PROBES[0]], 'the restore wrote only the probe the cook edited: the other probe of that blower already sat at what auto wants')
  t.is(device.posts.length, 2, 'one floor batch then one restore')

  const restored = await device.poll()
  t.is(sensorOf(restored, 'Pit_Probe').ta, 165, 'the device took the edited target')
  t.is(sensorOf(restored, 'Ambient').ta, FLOOR, 'the probe nobody edited stays at the seeded face')

  await store.db.close()
  device.close()
  t.end()
})

test('blower mode - a new grill clears the rows and gets written again', async (t) => {
  const device = grill(3408)
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'setip' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)

  const modes = new Map([[FIREBOX, 'off']])
  await store.set(blowerModeConfigKey(FIREBOX), 'off')

  const first = await device.poll()
  await applyBlowerModes(store, device.stoker, modes, first)
  t.is(device.posts.length, 1, 'the box was steered')
  t.is(await store.getSentinel('Ambient'), FLOOR, 'the rows say so')

  const cleared = await store.clearSentinels()
  t.is(cleared, 2, 'a stoker:setip clears every sentinel row, the way the lid-state rows are cleared')
  t.is(await store.getSentinel('Ambient'), null, 'the row is cleared, not dropped: absent is what says the app has not written this box')

  const steered = await applyBlowerModes(store, device.stoker, modes, first)
  t.deepEqual(steered.applied.map((entry) => entry.name), ['Pit_Probe', 'Ambient'], 'the new box gets its channels written again')
  t.is(device.posts.length, 2, 'the same sentinels are POSTed to the new device')
  t.is(await store.getSentinel('Ambient'), FLOOR, 'and the rows are rewritten for it')

  await store.db.close()
  device.close()
  t.end()
})

test('blower mode - a probe reporting no limits takes the documented fallbacks', async (t) => {
  const limitless = [
    {
      id: '5D00000000000001',
      name: 'Open_Probe',
      target: 225,
      blower: FIREBOX,
      current: { type: 'fixed', value: 120 }
    }
  ]

  const device = grill(3410, limitless, [{ id: FIREBOX, name: 'Firebox' }])
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'no limits' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)

  const first = await device.poll()
  const reported = sensorOf(first, 'Open_Probe')
  t.is(reported.th, null, 'the probe reports no ceiling')
  t.is(reported.tl, null, 'and no floor')

  t.is(blowerSentinel('off', reported, null), MIN_TARGET - 1, 'off sits one under MIN_TARGET when the probe names no floor')
  t.is(blowerSentinel('on', reported, 165), 165 + ON_MARGIN, 'on falls back to the margin over the saved target: nothing caps it')
  t.is(blowerSentinel('on', reported, null), 120 + ON_MARGIN, 'and over the reading when there is no target to aim at')

  const modes = new Map([[FIREBOX, 'off']])
  await store.set(blowerModeConfigKey(FIREBOX), 'off')
  await applyBlowerModes(store, device.stoker, modes, first)
  t.deepEqual(written(device.posts).flat(), ['5D00000000000001'], 'the fallback floor is POSTed')

  const held = await device.poll()
  t.is(sensorOf(held, 'Open_Probe').ta, MIN_TARGET - 1, 'the mock took it: the mock accepts anything, so this pins the shape the app posts, not proof the device takes it')
  t.is(blowerOf(held, FIREBOX).on, 0, 'and the derived flag follows')

  await store.set(targetConfigKey(hex, 'Open_Probe'), 165)
  await store.set(blowerModeConfigKey(FIREBOX), 'on')
  modes.set(FIREBOX, 'on')

  const fed = await applyBlowerModes(store, device.stoker, modes, held)
  t.deepEqual(fed.applied, [{ name: 'Open_Probe', sentinel: 165 + ON_MARGIN }], 'the margin sentinel is posted uncapped, because the probe reports no ceiling to cap it at')
  t.is(device.posts.length, 2, 'one POST per change, still')

  const fedReport = await device.poll()
  t.is(sensorOf(fedReport, 'Open_Probe').ta, 165 + ON_MARGIN, 'the device reports the margin back')
  t.is(blowerOf(fedReport, FIREBOX).on, 1, 'and feeds toward it')

  await store.db.close()
  device.close()
  t.end()
})

test('blower mode - the rows survive a worker restart', async (t) => {
  const path = await tmpDir(t)
  const device = grill(3411)

  const modes = new Map([[FIREBOX, 'off']])

  const first = await device.poll()
  let store = new Store({ path })
  const session = await store.createSession({ name: 'restart' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(blowerModeConfigKey(FIREBOX), 'off')
  await applyBlowerModes(store, device.stoker, modes, first)
  t.is(device.posts.length, 1, 'the box was steered before the worker died')

  const held = await device.poll()
  t.is(blowerOf(held, FIREBOX).on, 0, 'and still running down when the worker quits')

  await store.db.close()
  await store.storage.close()

  store = new Store({ path })
  t.is(await store.getSentinel('Pit_Probe'), FLOOR, 'a restarted worker reads the rows back from the ledger: it does not forget what it wrote')
  t.is(await store.getSentinel('Grill_Probe'), null, 'and reads back only the probes it actually owned')

  const again = await applyBlowerModes(store, device.stoker, modes, held)
  t.is(again.applied.length, 0, 'the restarted worker does not re-POST a sentinel it already holds')
  t.is(device.posts.length, 1, 'still one POST on the handler across the restart')

  const rows = await store.configRows('blower-sentinel:')
  t.deepEqual(rows.map((row) => row.key).sort(), [blowerSentinelConfigKey('Ambient'), blowerSentinelConfigKey('Pit_Probe')], 'and the restarted worker can find its rows without knowing the probe names')

  await store.db.close()
  device.close()
  t.end()
})

test('blower mode - a refused write lands no row and is retried', async (t) => {
  const device = stubborn(3409)
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'refused' })
  await store.set('currentSession', toHex(session.id.key))

  const modes = new Map([[FIREBOX, 'off']])
  await store.set(blowerModeConfigKey(FIREBOX), 'off')

  const mock = new StokerII(SENSORS, BLOWERS)
  const report = mock.config()
  const stoker = new Stoker('127.0.0.1:3409', 60 * 1000)
  const errors = []
  stoker.on('error', (err) => {
    errors.push(err)
  })

  const steered = await applyBlowerModes(store, stoker, modes, report)
  t.is(steered.applied.length, 0, 'nothing is claimed as steered: the app does not believe a write it could not take')
  t.deepEqual(steered.refused.map((entry) => entry.name), ['Pit_Probe', 'Ambient'], 'both probes are reported refused, so the worker can say it once')
  t.deepEqual(steered.refused.map((entry) => entry.sentinel), [FLOOR, FLOOR], 'at the sentinel it tried to post')
  t.is(device.taken(), 1, 'the handler took the batch even though it will not agree')
  t.is(errors.length, 1, 'the refusal is said once on the error channel')
  t.is(await store.getSentinel('Pit_Probe'), null, 'no row lands for a refused write')

  const retried = await applyBlowerModes(store, stoker, modes, report)
  t.deepEqual(retried.refused.map((entry) => entry.name), ['Pit_Probe', 'Ambient'], 'the next poll retries the same sentinel')
  t.is(device.taken(), 2, 'the retry reaches the handler again')

  stoker.close()
  device.close()
  await store.db.close()
  t.end()
})

test('blower mode - app controlled forces on below the session target and off above', async (t) => {
  const crossing = [
    {
      id: '5E00000000000001',
      name: 'Cross_Probe',
      target: 200,
      low: 32,
      high: 250,
      blower: FIREBOX,
      current: { type: 'increment', value: 150, amount: 40 }
    }
  ]

  const device = grill(3412, crossing, [{ id: FIREBOX, name: 'Firebox' }])
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'app' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(blowerModeConfigKey(FIREBOX), 'app')
  await store.set(targetConfigKey(hex, 'Cross_Probe'), 165)

  const modes = new Map([[FIREBOX, 'app']])

  const first = await device.poll()
  for (const mode of BLOWER_MODES) {
    t.notEqual(blowerSentinel(mode, sensorOf(first, 'Cross_Probe'), 165), null, `every switch the form offers (${mode}) produces a sentinel: BLOWER_MODES never outgrows blowerSentinel`)
  }
  t.is(blowerSentinel('app', sensorOf(first, 'Cross_Probe'), 165), 250, 'app below the session target posts the on sentinel at the probe high limit')

  const steered = await applyBlowerModes(store, device.stoker, modes, first)
  t.deepEqual(steered.applied, [{ name: 'Cross_Probe', sentinel: 250 }], 'the below-target probe is forced on')
  t.is(device.posts.length, 1, 'one POST reached the handler')

  const held = await device.poll()
  t.is(blowerOf(held, FIREBOX).on, 1, 'the blower runs on the held face')
  t.is(sensorOf(held, 'Cross_Probe').ta, 250, 'the device took the on sentinel')
  t.is(sensorOf(held, 'Cross_Probe').tc, 190, 'the probe has climbed past the session target since the steer')
  t.is(blowerSentinel('app', sensorOf(held, 'Cross_Probe'), 165), 31, 'app at or above the session target posts one under the floor')

  const crossed = await applyBlowerModes(store, device.stoker, modes, held)
  t.deepEqual(crossed.applied, [{ name: 'Cross_Probe', sentinel: 31 }], 'the crossed probe is forced off: app reads it above the target, not the device')
  t.is(device.posts.length, 2, 'the flip posts once more')

  t.is(blowerSentinel('app', sensorOf(first, 'Cross_Probe'), null), null, 'app with no saved target invents nothing')
  t.is(blowerSentinel('app', { tc: NaN, tl: 32, th: 250 }, 165), null, 'app cannot compare a probe that reads no number')

  const back = await device.poll()
  t.is(blowerOf(back, FIREBOX).on, 0, 'the derived flag follows the flip: the fan is now held off')

  await store.db.close()
  device.close()
  t.end()
})

test('blower mode - app controlled keeps a blower on if any probe reads below its target', async (t) => {
  const split = [
    {
      id: '5F00000000000001',
      name: 'Low_Probe',
      target: 200,
      low: 32,
      high: 250,
      blower: FIREBOX,
      current: { type: 'fixed', value: 150 }
    },
    {
      id: '5F00000000000002',
      name: 'High_Probe',
      target: 200,
      low: 32,
      high: 250,
      blower: FIREBOX,
      current: { type: 'fixed', value: 180 }
    }
  ]

  const device = grill(3413, split, [{ id: FIREBOX, name: 'Firebox' }])
  const store = new Store({ path: await tmpDir(t) })
  const session = await store.createSession({ name: 'any below' })
  const hex = toHex(session.id.key)
  await store.set('currentSession', hex)
  await store.set(blowerModeConfigKey(FIREBOX), 'app')
  await store.set(targetConfigKey(hex, 'Low_Probe'), 165)
  await store.set(targetConfigKey(hex, 'High_Probe'), 100)

  const modes = new Map([[FIREBOX, 'app']])

  const first = await device.poll()
  const steered = await applyBlowerModes(store, device.stoker, modes, first)
  t.deepEqual(steered.applied, [{ name: 'Low_Probe', sentinel: 250 }, { name: 'High_Probe', sentinel: 31 }], 'each probe is forced from its own session target: the below one on, the above one off')
  t.is(device.posts.length, 1, 'both faces go out in one POST: the form takes every field together')
  t.deepEqual(written(device.posts).flat().sort(), ['5F00000000000001', '5F00000000000002'], 'exactly the two probes of that blower')

  const held = await device.poll()
  t.is(sensorOf(held, 'Low_Probe').ta, 250, 'the below probe carries the on sentinel')
  t.is(sensorOf(held, 'High_Probe').ta, 31, 'the above probe carries the off sentinel')
  t.is(blowerOf(held, FIREBOX).on, 1, 'the blower stays on: the device runs it while ANY assigned probe satisfies tc < ta, so one held face is not enough to hold the blower')

  await store.db.close()
  device.close()
  t.end()
})

function grill (port, sensors = SENSORS, blowers = BLOWERS) {
  const mock = new StokerII(sensors, blowers)
  const posts = []
  const applyForm = mock.applyForm.bind(mock)

  mock.applyForm = (form) => {
    posts.push(Object.fromEntries(form))

    return applyForm(form)
  }

  const server = mock.listen(port, '127.0.0.1')
  const stoker = new Stoker(`127.0.0.1:${port}`, 60 * 1000)
  const polls = []

  stoker.on('data', (data) => {
    polls.push(data)
  })

  return {
    posts,
    stoker,
    poll: async () => {
      await stoker.getData()

      return polls[polls.length - 1]
    },
    close: () => {
      stoker.close()
      server.close()
    }
  }
}
