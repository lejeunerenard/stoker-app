import Hyperdb from 'hyperdb'
import CorestoreStorage from 'hypercore-storage'
import assert from 'assert'
import def from '../../spec/hyperdb/index.js'
import Timeseries from 'timeseries-db'
import { BLOWER_FIELD_PREFIX, TARGET_FIELD_PREFIX, STOKER_TARGET_FIELD_PREFIX, targetConfigKey, blowerNameConfigKey, LID_OPEN_FIELD, isLidOpenField, lidOpenStateKey, BLOWER_SENTINEL_CONFIG_PREFIX, blowerSentinelConfigKey } from '../../field-names.mjs'
import { ROLE_AIR } from '../lid-detect.mjs'

const NS = 'stoker-app'

// Datapoint series convention for the stoker view: measurement 'stoker' is
// the total view, the active session is a tag, the sensor (or blower) name
// is the field. Timeseries-db values are int-only, so temps are scaled ×10
// (tenths of a degree) on write and divided back on read.
const MEASUREMENT = 'stoker'
const SESSION_TAG_KEY = 'session'

// hex form of a session key's bytes — the renderer stores it as the
// `currentSession` config value, the worker derives it from a request
export function toHex (bytes) {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('')
}

function errorMessage (err) {
  if (err instanceof Error) return err.code ? `${err.code} ${err.message}` : err.message

  return String(err)
}

// a config row written only when it does not already carry the value: object
// rows (the persisted lid state) compare by their content, so a row rewritten
// every poll with the same content writes nothing
function sameValue (left, right) {
  if (left === right) return true
  if (left === null || right === null) return false
  if (typeof left !== typeof right) return false
  if (typeof left !== 'object') return false

  return JSON.stringify(left) === JSON.stringify(right)
}

// queue links swallow errors so a failed write cannot poison later links
function noop () {}

// TODO make this cryptographically random
// Random 32 byte key for the `@stoker-app/session` collection (`fixed32`)
function randomKey () {
  const key = Buffer.alloc(32)

  for (let i = 0; i < 32; i++) {
    key[i] = Math.floor(Math.random() * 256)
  }

  return key
}

export class Store {
  constructor (options = {}) {
    this.path = options.path
    this.storage = options.storage
    assert(this.path || this.storage, '[Store] path or storage is required')

    if (!this.storage) {
      this.storage = new CorestoreStorage(this.path)
    }
    this.db = Hyperdb.rocks(this.storage.rocks.columnFamily(`${NS}/local-store`), def)
    this.watchers = {}

    // hyperdb commits one insert/delete batch at a time, so db mutations run
    // through this chain: one writer at a time, call order preserved
    this.dbQueue = Promise.resolve(null)

    // timeseries-db overlay over the same hyperdb; needs the
    // @timeseries-db/{series-data,series-ids,series-id-latest} collections
    // registered in build.mjs. One instance for the process: it holds the
    // series-id counter and per-batch series cache
    this.ts = new Timeseries(this.db)

    // session + sensor pairs whose target config row has already been looked
    // up. in-memory only: a restarted app re-reads a pair once and the seed
    // writes nothing. note the marker means "looked up", so anything that ever
    // deletes a target row will not be re-seeded for a pair already marked
    this.targetSeeded = new Set()
  }

  // Chain a db mutation onto the write queue; returns the mutation's promise
  async dbWrite (fn) {
    const run = this.dbQueue.then(fn)
    this.dbQueue = run.then(noop, noop)
    return run
  }

  // the renderer clears `currentSession` with `''`, so "no session" is `null`
  // by the time anything reads it
  async sessionKey () {
    return await this.get('currentSession') || null
  }

  // the app owns the target: seed a session's target from the device's reported
  // `ta` the first time a sensor is polled, as one touch-one write batch read
  // inside its own write-queue link — a target queued ahead of it wins, and the
  // poll queued after it already sees it. nothing is awaited above the `dbWrite`
  // call, which is what queues this link in call order: keep it that way or the
  // ordering against a queued `recordStoker` silently stops holding
  async seedTargets (data) {
    let seeded = 0

    const committed = this.dbWrite(async () => {
      const sessionKey = await this.sessionKey()
      if (sessionKey === null) return 0

      for (const sensor of data.stoker.sensors || []) {
        if (!Number.isFinite(sensor.ta)) continue

        const seen = `${sessionKey}:${sensor.name}`
        if (this.targetSeeded.has(seen)) continue

        const key = targetConfigKey(sessionKey, sensor.name)
        if (await this.configGet(key)) {
          this.targetSeeded.add(seen)
          continue
        }

        await this.db.insert(`@${NS}/config`, { key, value: sensor.ta })
        this.targetSeeded.add(seen)
        seeded += 1
      }

      if (seeded) await this.db.flush()
      return seeded
    })

    return committed.then(() => seeded)
  }

  // Record one stoker poll: a series per sensor (field = sensor name), the
  // session's target for that sensor when one is set (field = `target-` +
  // sensor name), the target the stoker itself reports for it (field =
  // `stoker-target-` + sensor name), and one per blower (0/1 flag, pre-scaled
  // ×10 like temps so ÷10 on read is 1/0), committed in a single flush. The
  // active session is read inside the closure: the tag is whatever session is
  // current when this batch commits
  async recordStoker (data, timestamp = new Date(), lidOpen = null) {
    const recorded = []

    return this.dbWrite(async () => {
      const sessionKey = await this.sessionKey()
      const tags = sessionKey
        ? [{ key: SESSION_TAG_KEY, value: sessionKey }]
        : []

      for (const sensor of data.stoker.sensors || []) {
        await this.ts.insert(MEASUREMENT, tags, sensor.name, timestamp, Math.round(sensor.tc * 10))
        recorded.push({ name: sensor.name, tempCurrent: sensor.tc, timestamp })

        if (sessionKey === null) continue

        const target = await this.get(targetConfigKey(sessionKey, sensor.name))
        if (target !== null) {
          await this.ts.insert(MEASUREMENT, tags, TARGET_FIELD_PREFIX + sensor.name, timestamp, Math.round(target * 10))
          recorded.push({ name: TARGET_FIELD_PREFIX + sensor.name, tempCurrent: target, timestamp })
        }

        if (Number.isFinite(sensor.ta)) {
          await this.ts.insert(MEASUREMENT, tags, STOKER_TARGET_FIELD_PREFIX + sensor.name, timestamp, Math.round(sensor.ta * 10))
          recorded.push({ name: STOKER_TARGET_FIELD_PREFIX + sensor.name, tempCurrent: sensor.ta, timestamp })
        }
      }
      for (const blower of data.stoker.blowers || []) {
        await this.ts.insert(MEASUREMENT, tags, BLOWER_FIELD_PREFIX + blower.id, timestamp, blower.on ? 10 : 0)
        recorded.push({ name: BLOWER_FIELD_PREFIX + blower.id, tempCurrent: blower.on ? 1 : 0, timestamp })
      }

      if (lidOpen === 0 || lidOpen === 1) {
        await this.ts.insert(MEASUREMENT, tags, LID_OPEN_FIELD, timestamp, lidOpen ? 10 : 0)
        recorded.push({ name: LID_OPEN_FIELD, tempCurrent: lidOpen ? 1 : 0, timestamp })
      }

      await this.ts.flush()
      return recorded
    })
  }

  // All datapoints for a session: a series-ids prefix scan by (measurement,
  // session tag), then one range scan per field on series-data. `since` is an
  // inclusive lower bound in the query (the identity-only `lte` bound is open
  // above), so a fetch is everything at or after it — inclusive because one
  // poll timestamp carries several fields, which is what keeps a partly
  // delivered fetch from losing points (the renderer dedupes on name +
  // timestamp). Bounded scans keep per-poll cost flat
  async getSessionDatapoints (sessionId, since = null) {
    const tags = [{ key: SESSION_TAG_KEY, value: toHex(sessionId.key) }]

    // matching gte+lte identity: a gte-only bound is an open range scan and
    // would include other sessions' series
    const bound = { measurement: MEASUREMENT, tags }
    const points = []
    for await (const row of await this.ts.findSeries({ gte: bound, lte: bound })) {
      const identity = { measurement: MEASUREMENT, tags: row.tags, field: row.field }
      const search = since
        ? { gte: { ...identity, timestamp: since }, lte: identity }
        : { gte: identity, lte: identity }
      for await (const point of await this.ts.find(search)) {
        points.push({ name: row.field, tempCurrent: point.value / 10, timestamp: point.timestamp })
      }
    }

    points.sort((a, b) => Number(a.timestamp) - Number(b.timestamp))
    return points
  }

  // JSONL export of a session: a header line with the session record, then
  // one line per poll timestamp grouping the fields recorded by `recordStoker`
  // (sensor name → temp, `target-<name>` → target, `stoker-target-<name>` → the
  // stoker's own target, `blower-<id>` → 0/1 unwrapped back to the blower id)
  async * exportSession (sessionId) {
    const session = await this.db.get(`@${NS}/session`, { id: sessionId })
    // exporting a deleted session still yields its datapoints: the header just
    // drops out
    if (session) {
      yield JSON.stringify({
        session: {
          name: session.name,
          createdOn: session.id.createdOn.toISOString()
        }
      })
    }

    const points = await this.getSessionDatapoints(sessionId)

    let group = null
    let groupKey = null

    const flush = () => {
      if (group === null) return null
      const record = {
        timestamp: new Date(groupKey).toISOString(),
        sensors: group.sensors,
        targets: group.targets,
        stokerTargets: group.stokerTargets,
        blowers: group.blowers,
        lidOpen: group.lidOpen
      }
      group = null
      return JSON.stringify(record)
    }

    for (const point of points) {
      const timestamp = Number(point.timestamp)
      if (timestamp !== groupKey) {
        const line = flush()
        if (line !== null) yield line
        groupKey = timestamp
        group = { sensors: {}, targets: {}, stokerTargets: {}, blowers: {}, lidOpen: null }
      }
      if (point.name.startsWith(BLOWER_FIELD_PREFIX)) {
        group.blowers[point.name.slice(BLOWER_FIELD_PREFIX.length)] = point.tempCurrent
      } else if (isLidOpenField(point.name)) {
        group.lidOpen = point.tempCurrent
      } else if (point.name.startsWith(STOKER_TARGET_FIELD_PREFIX)) {
        group.stokerTargets[point.name.slice(STOKER_TARGET_FIELD_PREFIX.length)] = point.tempCurrent
      } else if (point.name.startsWith(TARGET_FIELD_PREFIX)) {
        group.targets[point.name.slice(TARGET_FIELD_PREFIX.length)] = point.tempCurrent
      } else {
        group.sensors[point.name] = point.tempCurrent
      }
    }

    const last = flush()
    if (last !== null) yield last
  }

  // `createdOn` defaults to now, `key` is generated automatically
  async createSession (fields) {
    assert(fields.name, '[Store] session name is required')

    const session = {
      id: {
        createdOn: new Date(),
        key: randomKey()
      },
      name: fields.name
    }

    return this.dbWrite(async () => {
      await this.db.insert(`@${NS}/session`, session)
      await this.db.flush()

      return session
    })
  }

  getSessions () {
    // TODO Consider if the use case elsewhere needs the query cursor instead of the result array.
    // Also might want to stream instead of do it all at once.
    // The query stream fully drains (and self-closes) on toArray
    return this.db.find(`@${NS}/session`).toArray()
  }

  async updateSession (sessionId, name) {
    // not queued: callers await these one at a time
    const existing = await this.db.get(`@${NS}/session`, { id: sessionId })
    if (!existing) throw new Error('[Store] no session found for sessionId')

    return this.dbWrite(async () => {
      // Re-inserting the same `id.key` updates the existing entry
      await this.db.insert(`@${NS}/session`, { id: existing.id, name })
      await this.db.flush()

      return { id: existing.id, name }
    })
  }

  async deleteSession (sessionId) {
    return this.dbWrite(async () => {
      await this.db.delete(`@${NS}/session`, { id: sessionId })
      await this.db.flush()

      return true
    })
  }

  // `@stoker-app/config` row access. A read-then-write pair that has to see
  // every earlier queued write runs inside a write-queue link, where they have
  // already committed: that is what keeps a queued target ahead of the seed from
  // being walked over. `get` outside a link is for rows nothing else races
  async configGet (key) {
    return await this.db.get(`@${NS}/config`, { key })
  }

  async configSet (key, value) {
    await this.db.insert(`@${NS}/config`, { key, value })
    await this.db.flush()
  }

  // watchers run after the commit and outside the queue link (a watcher that
  // wrote to the store would deadlock behind its own link); a throwing watcher
  // must not reject the write
  notifyWatchers (key, value, existing) {
    if (!(key in this.watchers)) return

    for (const fn of this.watchers[key]) {
      try {
        fn(value, existing ? existing.value : null)
      } catch (err) {
        console.log('config watcher error', err)
      }
    }
  }

  async set (key, value) {
    let existing = null

    const committed = this.dbWrite(async () => {
      existing = await this.configGet(key)
      await this.configSet(key, value)

      return true
    })

    return committed.then(() => {
      this.notifyWatchers(key, value, existing)

      return true
    })
  }

  // a config row written only when it does not already carry the value: the
  // read and the write share one queue link, so a row some earlier link wrote
  // is already visible here and an overlapping poll cannot re-write it
  async setIfChanged (key, value) {
    let existing = null
    let changed = false

    const committed = this.dbWrite(async () => {
      existing = await this.configGet(key)
      if (existing !== null && sameValue(existing.value, value)) return false

      changed = true
      await this.configSet(key, value)

      return true
    })

    return committed.then(() => {
      if (changed) this.notifyWatchers(key, value, existing)

      return changed
    })
  }

  async recordBlowerNames (blowers) {
    const written = []
    const failed = []

    for (const blower of blowers || []) {
      if (!blower.id || blower.name === undefined || blower.name === null) continue

      const key = blowerNameConfigKey(blower.id)

      try {
        if (await this.setIfChanged(key, blower.name)) written.push(blower.id)
      } catch (err) {
        failed.push({
          blowerId: blower.id,
          message: `the name ${blower.id} is called by could not be recorded: ${errorMessage(err)}`
        })
      }
    }

    return { written, failed }
  }

  // the lid event is a fact about the physical box, so its row is keyed by
  // sensor name alone: session-scoping it would end an event mid-cook on a
  // session switch. A poll the detector made no claim on writes nothing, which
  // is what keeps an arm instant that the box is still inside alive across a
  // mode switch and a restart instead of recording a box it never claimed closed
  async persistLidState (claims, open, stamp) {
    if (open === null) return []

    const at = Number(stamp)
    const written = []

    for (const probe of claims) {
      if (probe.role !== ROLE_AIR) continue

      const value = probe.armed === 1 ? { armedAt: probe.armedAt, since: at } : null

      if (await this.setIfChanged(lidOpenStateKey(probe.name), value)) written.push(probe.name)
    }

    return written
  }

  async getSentinel (sensorName) {
    return this.get(blowerSentinelConfigKey(sensorName))
  }

  async setSentinel (sensorName, value) {
    return this.set(blowerSentinelConfigKey(sensorName), value)
  }

  async clearSentinels () {
    let cleared = 0

    for (const row of await this.configRows(BLOWER_SENTINEL_CONFIG_PREFIX)) {
      if (row.value === null) continue

      await this.set(row.key, null)
      cleared += 1
    }

    return cleared
  }

  // config rows under a key prefix: what a restarted worker reads back before
  // it seeds its tracks, since it cannot know the sensor names it persisted.
  // The upper bound only narrows the scan (keys sorted above it can still only
  // be missed if their first post-prefix byte orders beyond it, which device
  // names never do); the filter is what excludes everything scanned within
  async configRows (prefix) {
    const rows = []
    for (const entry of await this.db.find(`@${NS}/config`, { gte: { key: prefix }, lte: { key: `${prefix}\uffff` } }).toArray()) {
      if (!entry.key.startsWith(prefix)) continue

      rows.push({ key: entry.key, value: entry.value })
    }

    return rows
  }

  async get (key) {
    const entry = await this.configGet(key)
    if (entry) return entry.value

    return null
  }

  onDidChange (key, cb) {
    this.watchers[key] = this.watchers[key] || []
    this.watchers[key].push(cb)
  }
}
