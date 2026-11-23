import test from 'tape'
import tmpDir from 'test-tmp'
import { Store } from '../workers/store/index.mjs'
import { blowerNameConfigKey } from '../field-names.mjs'
import StokerII from 'mock-rocks-bbq-stokerii'

const withName = (blowerId, name) => {
  return { stoker: { sensors: [], blowers: [{ id: blowerId, name, on: 1 }] } }
}

test('store - blower name rows', async (t) => {
  const store = new Store({ path: await tmpDir(t) })

  const stoker = new StokerII([
    {
      id: '5D000012BCE31030',
      name: 'BGE_Temp',
      target: 225,
      current: { type: 'fixed', value: 210 }
    }
  ], [
    {
      id: '500000002BEE5C3A',
      name: 'Firebox'
    }
  ])

  const poll = stoker.config()
  const blowerId = poll.stoker.blowers[0].id
  const nameKey = blowerNameConfigKey(blowerId)

  // the name row is written once per change, so what is counted is the writes a
  // watcher on the row sees rather than the row reading back the same name
  const nameWrites = []
  store.onDidChange(nameKey, (_, previous) => nameWrites.push(previous))

  const first = await store.recordBlowerNames(poll.stoker.blowers)
  t.is(first.written.length, 1, 'the name the stoker calls its blower is recorded')
  t.is(nameWrites.length, 1, 'as one write')
  t.is(await store.get(nameKey), 'Firebox', 'and the row carries it')

  const second = await store.recordBlowerNames(stoker.config().stoker.blowers)
  t.is(second.written.length, 0, 'the next poll reporting the same name writes nothing')
  t.is(nameWrites.length, 1, 'and the row was not rewritten')

  const renamed = await store.recordBlowerNames(withName(blowerId, 'Firebox II').stoker.blowers)
  t.is(renamed.written.length, 1, 'a blower the stoker starts calling it by a new name gets the row rewritten')
  t.is(nameWrites.length, 2, 'and the rewrite notified the watcher as the first write did')
  t.is(await store.get(nameKey), 'Firebox II', 'and the row says the new name')

  t.is((await store.recordBlowerNames([{ id: '500000002BEE5C3B' }])).written.length, 0, 'a blower reporting no name records nothing')
  t.is(await store.get(blowerNameConfigKey('500000002BEE5C3B')), null, 'and has no row')
  t.is((await store.recordBlowerNames([{ id: '', name: 'Ghost' }])).written.length, 0, 'a blower reporting no id owns no row')
  t.is((await store.recordBlowerNames(undefined)).written.length, 0, 'a poll that reports no blowers writes nothing and says nothing')

  // a row the db refuses: the label the stats table shows for that blower stays
  // the id, so the failure is reported rather than left silent, and it has to
  // carry the code the db gave or the user cannot grep what died
  const dying = new Store({ path: await tmpDir(t) })
  const dyingId = '500000002BEE5C3A'
  const rejected = new Error('rocks died')
  rejected.code = 'EROCKS'
  dying.configSet = async (_, value) => {
    throw rejected
  }

  const failed = await dying.recordBlowerNames([
    { id: dyingId, name: 'Firebox' },
    { id: '500000002BEE5C3B', name: 'Second' }
  ])
  t.is(failed.written.length, 0, 'nothing is claimed written when the db rejects the rows')
  t.is(failed.failed.length, 2, 'each blower of that poll is reported once, none of them silently skipped')
  t.ok(failed.failed.every((entry) => entry.message.indexOf('EROCKS rocks died') !== -1), 'and the message carries the code the db gave')
  t.ok(failed.failed.some((entry) => entry.blowerId === dyingId), 'attributed to the blower it is about')

  await store.db.close()
  await dying.db.close()
})
