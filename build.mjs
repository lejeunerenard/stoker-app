import Hyperschema from 'hyperschema'
import Hyperdb from 'hyperdb/builder'
import HRPCBuilder from 'hrpc'
import { generateSchema, NS as STOKERII_NS } from './builder/rocks-bbq-stokerii/index.mjs'
import { generateSchema as generateTimeseriesSchema, generateDb as generateTimeseriesDb } from 'timeseries-db/generate-schema'

const SCHEMA_DIR = './spec/hyperschema'
const DB_DIR = './spec/hyperdb'
const HRPC_DIR = './spec/hrpc'

const NS = 'stoker-app'

// Hyperschema
const schema = Hyperschema.from(SCHEMA_DIR)
const stoker = schema.namespace(NS)

stoker.register({
  name: 'config',
  compact: true,
  fields: [
    {
      name: 'key',
      type: 'string',
      required: true
    },
    {
      name: 'value',
      type: 'json',
      required: true
    }
  ]
})

stoker.register({
  name: 'config-get-request',
  compact: true,
  fields: [
    {
      name: 'key',
      type: 'string',
      required: true
    }
  ]
})

stoker.register({
  name: 'config-get-response',
  compact: true,
  fields: [
    {
      name: 'value',
      type: 'json'
    }
  ]
})

stoker.register({
  name: 'config-set-request',
  compact: true,
  fields: [
    {
      name: 'key',
      type: 'string',
      required: true
    },
    {
      name: 'value',
      type: 'json',
      required: true
    }
  ]
})

stoker.register({
  name: 'config-set-response',
  compact: true,
  fields: [
    {
      name: 'success',
      type: 'bool',
      required: true
    }
  ]
})

generateSchema(schema)

// timeseries-db overlay types (the library mixin's `tag`, `series-id`, ...
// structs): registered here so they land in the single
generateTimeseriesSchema(schema)

stoker.register({
  name: 'session-id',
  fields: [
    {
      name: 'createdOn',
      type: 'date',
      required: true
    },
    {
      name: 'key',
      type: 'fixed32',
      required: true
    }
  ]
})

stoker.register({
  name: 'session',
  fields: [
    {
      name: 'id',
      type: `@${NS}/session-id`,
      required: true
    },
    {
      name: 'name',
      type: 'string',
      required: true
    }
  ]
})

stoker.register({
  name: 'stoker-datapoint',
  compact: false,
  fields: [
    {
      name: 'stoker',
      type: `@${STOKERII_NS}/stoker`,
      required: true
    },
    {
      name: 'timestamp',
      type: 'date',
      required: true
    }
  ]
})

stoker.register({
  name: 'sensor-data',
  compact: false,
  fields: [
    {
      name: 'name',
      type: 'string',
      required: true
    },
    {
      name: 'tempCurrent',
      type: 'float32',
      required: true
    },
    {
      name: 'timestamp',
      type: 'date',
      required: true
    }
  ]
})

stoker.register({
  name: 'session-data-request',
  compact: false,
  fields: [
    {
      name: 'sessionId',
      type: `@${NS}/session-id`,
      required: true
    },
    {
      // live-chart cursor: datapoints strictly after this timestamp; the
      // renderer chains one finite stream per request (hrpc v4 streams
      // always end, open-ended follow streams are not supported)
      name: 'since',
      type: 'date'
    }
  ]
})

stoker.register({
  name: 'session-data-response',
  compact: false,
  fields: [
    {
      name: 'sensors',
      type: `@${NS}/sensor-data`,
      array: true,
      required: true
    }
  ]
})

stoker.register({
  name: 'get-sessions-request',
  compact: false,
  fields: []
})

stoker.register({
  name: 'get-sessions-response',
  compact: false,
  fields: [
    {
      name: 'sessions',
      type: `@${NS}/session`,
      array: true,
      required: true
    }
  ]
})

stoker.register({
  name: 'session-create-request',
  compact: false,
  fields: [
    {
      name: 'name',
      type: 'string',
      required: true
    }
  ]
})

stoker.register({
  name: 'session-delete-request',
  compact: false,
  fields: [
    {
      name: 'sessionId',
      type: `@${NS}/session-id`,
      required: true
    }
  ]
})

stoker.register({
  name: 'session-delete-response',
  compact: true,
  fields: [
    {
      name: 'success',
      type: 'bool',
      required: true
    }
  ]
})

stoker.register({
  name: 'session-edit-request',
  compact: false,
  fields: [
    {
      name: 'sessionId',
      type: `@${NS}/session-id`,
      required: true
    },
    {
      name: 'name',
      type: 'string',
      required: true
    }
  ]
})

stoker.register({
  name: 'session-export-request',
  compact: false,
  fields: [
    {
      name: 'sessionId',
      type: `@${NS}/session-id`,
      required: true
    }
  ]
})

// plain request/response: the worker reads the whole session and replies
// with its JSONL lines; a store read failure rejects the handler, which
// hrpc turns into an error response frame the awaited client call throws.
// New type name: hyperschema forbids removing fields, so the stream-era
// `session-export-response` (lines/done/error) stays as schema history
// unused by any op
stoker.register({
  name: 'session-export-response',
  compact: false,
  fields: [
    {
      name: 'lines',
      type: 'string',
      array: true,
      required: true
    }
  ]
})

stoker.register({
  name: 'worker-event-request',
  compact: true,
  fields: [
    {
      name: 'name',
      type: 'string',
      required: true
    }
  ]
})

stoker.register({
  name: 'worker-started-request',
  compact: true,
  fields: []
})

stoker.register({
  name: 'stoker-not-found-request',
  compact: true,
  fields: []
})

stoker.register({
  name: 'stoker-error-request',
  compact: true,
  fields: [
    {
      name: 'message',
      type: 'string'
    }
  ]
})

stoker.register({
  name: 'apply-update-request',
  compact: true,
  fields: []
})

stoker.register({
  name: 'apply-update-response',
  compact: true,
  fields: [
    {
      name: 'ok',
      type: 'bool',
      required: true
    },
    {
      name: 'error',
      type: 'string'
    }
  ]
})

Hyperschema.toDisk(schema, { esm: false })

// HyperDB
const db = Hyperdb.from(SCHEMA_DIR, DB_DIR)
const stokerDb = db.namespace(NS)

stokerDb.collections.register({
  name: 'config',
  schema: `@${NS}/config`,
  key: ['key']
})

// `id.key` is a random 32 byte key per session, the created date lives in
// `id.createdOn` and is set automatically when the session is created
stokerDb.collections.register({
  name: 'session',
  schema: `@${NS}/session`,
  key: ['id.key']
})

// timeseries-db overlay, straight from the library's mixin
generateTimeseriesDb(db)

Hyperdb.toDisk(db, { esm: false })

// HRPC
const rpcBuilder = HRPCBuilder.from(SCHEMA_DIR, HRPC_DIR)
const rpc = rpcBuilder.namespace(NS)

rpc.register({
  name: 'store-get',
  request: { name: `@${NS}/config-get-request` },
  response: { name: `@${NS}/config-get-response` }
})

rpc.register({
  name: 'store-set',
  request: { name: `@${NS}/config-set-request` },
  response: { name: `@${NS}/config-set-response` }
})

rpc.register({
  name: 'get-sessions',
  request: {
    name: `@${NS}/get-sessions-request`,
  },
  response: {
    name: `@${NS}/get-sessions-response`
  }
})

rpc.register({
  name: 'session-data',
  request: {
    name: `@${NS}/session-data-request`,
    stream: false
  },
  response: {
    name: `@${NS}/session-data-response`,
    stream: true
  }
})

rpc.register({
  name: 'create-session',
  request: { name: `@${NS}/session-create-request` },
  response: { name: `@${NS}/session` }
})

rpc.register({
  name: 'delete-session',
  request: { name: `@${NS}/session-delete-request` },
  response: { name: `@${NS}/session-delete-response` }
})

rpc.register({
  name: 'edit-session',
  request: { name: `@${NS}/session-edit-request` },
  response: { name: `@${NS}/session` }
})

rpc.register({
  name: 'export-session',
  request: { name: `@${NS}/session-export-request` },
  response: { name: `@${NS}/session-export-response` }
})

rpc.register({
  name: 'worker-event',
  request: {
    name: `@${NS}/worker-event-request`,
    send: true
  }
})

rpc.register({
  name: 'worker-started',
  request: {
    name: `@${NS}/worker-started-request`,
    send: true
  }
})

rpc.register({
  name: 'stoker-not-found',
  request: {
    name: `@${NS}/stoker-not-found-request`,
    send: true
  }
})

rpc.register({
  name: 'stoker-error',
  request: {
    name: `@${NS}/stoker-error-request`,
    send: true
  }
})

rpc.register({
  name: 'apply-update',
  request: {
    name: `@${NS}/apply-update-request`
  },
  response: {
    name: `@${NS}/apply-update-response`
  }
})

HRPCBuilder.toDisk(rpcBuilder, { esm: false })
