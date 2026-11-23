import test from 'tape'
import tmpDir from 'test-tmp'
import { Store, toHex } from '../workers/store/index.mjs'

// Exports read the datapoints back through `store.exportSession`: JSONL with
// a header line, then one line per poll timestamp grouping every recorded
// field (sensor temps + blower 0/1 flags)
test('store - session jsonl export', async (t) => {
  const store = new Store({ path: await tmpDir(t) })

  const session = await store.createSession({ name: 'export test' })
  await store.set('currentSession', toHex(session.id.key))

  const timestamp = new Date()
  const poll = {
    stoker: {
      sensors: [
        { id: '1', name: 'Brisket', tc: 165.5 },
        { id: '2', name: 'Butt', tc: 70.25 }
      ],
      blowers: [{ id: 'b1', name: 'Main Blower', on: true }]
    }
  }
  await store.recordStoker(poll, timestamp)
  await store.recordStoker(
    {
      stoker: {
        sensors: [{ id: '1', name: 'Brisket', tc: 170 }],
        blowers: [{ id: 'b1', name: 'Main Blower', on: false }]
      }
    },
    new Date(Number(timestamp) + 1000)
  )

  // another session's points and an idle poll must not leak into the export
  const other = await store.createSession({ name: 'other session' })
  await store.set('currentSession', toHex(other.id.key))
  await store.recordStoker(
    { stoker: { sensors: [{ id: '3', name: 'Tri-tip', tc: 133 }], blowers: [] } },
    new Date(Number(timestamp) + 1500)
  )
  await store.set('currentSession', '')
  await store.recordStoker(
    { stoker: { sensors: [{ id: '1', name: 'Brisket', tc: 200 }], blowers: [] } },
    new Date(Number(timestamp) + 2000)
  )

  const lines = []
  for await (const line of store.exportSession(session.id)) lines.push(line)

  t.is(lines.length, 3, 'header line plus one line per poll timestamp')

  const header = JSON.parse(lines[0])
  t.is(header.session.name, 'export test', 'header line carries the session record')
  t.is(typeof header.session.createdOn, 'string', 'header createdOn is ISO-encoded')

  const first = JSON.parse(lines[1])
  t.is(first.timestamp, timestamp.toISOString(), 'first poll line is at its timestamp')
  t.is(first.sensors.Brisket, 165.5, 'sensor temps export under sensor names')
  // timeseries-db is int-only: temps are stored ×10, so reads land at tenths
  t.is(first.sensors.Butt, 70.3, 'second sensor kept on the same line, tenths-rounded')
  t.is(first.blowers.b1, 1, 'blower on exports as 1 keyed by blower id')
  t.equal('stokerTargets' in first, true, 'the device target map is on every poll line')
  t.equal('Brisket' in first.stokerTargets, false, 'a poll the device reports no target for carries no device target entry')

  const second = JSON.parse(lines[2])
  t.is(second.timestamp, new Date(Number(timestamp) + 1000).toISOString(), 'second poll gets its own line')
  t.is(second.sensors.Brisket, 170, 'newest temp on the second line')
  t.is(second.blowers.b1, 0, 'blower off exports as 0')
  t.equal('Butt' in second.sensors, false, 'fields not polled at a timestamp are absent from its line')

  const otherLines = []
  for await (const line of store.exportSession(other.id)) otherLines.push(line)
  t.is(otherLines.length, 2, 'other session exports its own header plus one line')
  t.is(JSON.parse(otherLines[1]).sensors['Tri-tip'], 133, 'other session line holds only its datapoints')

  // a session with no datapoints still exports its header
  const empty = await store.createSession({ name: 'empty session' })
  const emptyLines = []
  for await (const line of store.exportSession(empty.id)) emptyLines.push(line)
  t.is(emptyLines.length, 1, 'empty session exports just its header line')

  // a deleted session drops the header but its points are still readable
  await store.deleteSession(other.id)
  const deletedLines = []
  for await (const line of store.exportSession(other.id)) deletedLines.push(line)
  t.is(deletedLines.length, 1, 'deleted session export drops the header, keeps its datapoints')
  t.is(JSON.parse(deletedLines[0]).sensors['Tri-tip'], 133, 'deleted session datapoints still export')

  await store.db.close()
})
