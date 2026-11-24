import test from 'tape'
import fs from 'node:fs'
import path from 'node:path'

// The Bare worker is the only place this app reads this class of breakage, and the
// suite never reached it: nothing loads `workers/main.mjs`, and Bare decides a module's
// type from its EXTENSION rather than its contents (a `.js` module is compiled as a
// CommonJS script, so an `export` in one is a SyntaxError at worker start) and links an
// ESM import against that module's real exports (a default import of a module with no
// `export default` is `does not provide an export named 'default'`). Node reparses the
// first and reports the second only to whoever loaded it, which the suite never was. So
// the graph itself is what has to be checked, from source text and without starting the
// sidecar.
//
// The walk is lexical, as the rule is a lexical rule: the same import/require shapes the
// app writes, plus the extensionless `require` a CommonJS module uses.
const ROOT = process.cwd()

function read (file) {
  return fs.readFileSync(file, 'utf8')
}

// what the file says it is, by its contents
function contents (src) {
  const exports = new Set()
  let hasDefault = false

  for (const match of src.matchAll(/export\s+(?:async\s+function|const|let|var|class|function)\s+([A-Za-z_$][\w$]*)/g)) exports.add(match[1])
  for (const match of src.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of match[1].split(',')) {
      const bits = part.trim().split(/\s+as\s+/)
      if (!bits[0]) continue

      const name = bits[1] ?? bits[0]
      if (name === 'default') hasDefault = true
      else exports.add(name)
    }
  }
  if (/export\s+default/.test(src)) hasDefault = true

  const cjsKeys = new Set()
  for (const match of src.matchAll(/(?:^|[^.\w])exports\.([A-Za-z_$][\w$]*)\s*=/g)) cjsKeys.add(match[1])
  const object = src.match(/module\.exports\s*=\s*\{/)
  if (object) {
    const open = src.indexOf('{', object.index)
    let depth = 0
    let close = open
    for (let at = open; at < src.length; at++) {
      if (src[at] === '{') depth++
      else if (src[at] === '}') {
        depth--
        if (depth === 0) {
          close = at
          break
        }
      }
    }

    for (const match of src.slice(open, close + 1).matchAll(/(?:^|[,{])\s*([A-Za-z_$][\w$]*)\s*(?=[,:}])/g)) cjsKeys.add(match[1])
  }

  return {
    esm: /(^|\n)\s*(?:export|import)\s/.test(src) || /(^|\n)\s*import\s*\(/.test(src),
    exports,
    hasDefault,
    // a single `module.exports = Name` carries whatever names the importer asks for
    single: /module\.exports\s*=\s*[A-Za-z_$][\w$]*\s*(?:\r?\n|;|$)/.test(src),
    cjsKeys
  }
}

// what the file asks for, by relative path: the specifiers that name files rather than
// packages, since packages are resolved by the `package.json#imports` map and never by a
// path that can be walked here
function asks (src) {
  const found = []

  const statics = /(?:^|\n)\s*(?:import|export)\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g
  for (const match of src.matchAll(statics)) found.push({ clause: match[1], spec: match[2] })
  for (const match of src.matchAll(/(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g)) found.push({ clause: '', spec: match[1] })
  for (const match of src.matchAll(/const\s*\{([^}]*)\}\s*=\s*require\s*\(\s*['"]([^'"]+)['"]/g)) found.push({ clause: '{' + match[1] + '}', spec: match[2] })
  for (const match of src.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['"]([^'"]+)['"]/g)) found.push({ clause: match[1], spec: match[2] })
  for (const match of src.matchAll(/(?:^|\n)\s*require\s*\(\s*['"]([^'"]+)['"]/g)) found.push({ clause: '', spec: match[1] })

  return found.filter(({ spec }) => {
    return spec.startsWith('./') || spec.startsWith('../')
  })
}

function clause (text) {
  const body = text.trim()
  if (!body) return { named: [], whole: true }
  if (body.startsWith('{')) {
    const named = []
    for (const part of body.slice(1, -1).split(',')) {
      const t = part.trim()
      if (!t) continue

      named.push(t.split(/\s+as\s+/)[0])
    }

    return { named, whole: false }
  }

  return { named: [], whole: true }
}

// the entry the renderer actually asks the worker for: read from the bridge rather than
// written here, so the check cannot drift away from the app
const bridge = read(path.join(ROOT, 'renderer/stores/bridge.js'))
const entry = bridge.match(/main:\s*'\/([^']+)'/)

test('the worker entry the renderer names is a real module', async (t) => {
  t.ok(entry !== undefined, 'the bridge names a worker entry')

  const entryFile = path.join(ROOT, entry[1])
  t.is(path.extname(entryFile), '.mjs', 'and it is an ESM module: the Bare worker imports it by path, so an extensionless or .js entry is compiled as a script')
  t.ok(fs.existsSync(entryFile), 'and it is there')
})

test('the worker graph obeys the rules Bare checks at load time', async (t) => {
  const seen = new Set()
  const outside = []
  const library = path.join(ROOT, 'node_modules')
  const queue = [path.join(ROOT, entry[1])]

  while (queue.length) {
    const file = queue.shift()
    if (seen.has(file) || !fs.existsSync(file)) continue

    seen.add(file)

    const src = read(file)
    const own = contents(src)
    const ext = path.extname(file)
    const name = path.relative(ROOT, file)

    if (ext === '.js' && own.esm) t.ok(false, `${name} is a .js module using ESM syntax: Bare compiles it as CommonJS and the worker fails on the export`)
    if (ext === '.mjs' && !own.esm) t.ok(false, `${name} is a .mjs module with no ESM syntax`)

    for (const { clause: text, spec } of asks(src)) {
      let target = path.resolve(path.dirname(file), spec)
      if (!fs.existsSync(target) && fs.existsSync(`${target}.js`)) target = `${target}.js`

      if (!fs.existsSync(target)) {
        t.ok(false, `${name} asks for ${spec}, which resolves to no file`)
        continue
      }

      if (target.startsWith(library + path.sep)) {
        outside.push(`${name} -> ${path.relative(ROOT, target)}`)
        continue
      }

      queue.push(target)

      const targetSrc = read(target)
      const targetOwn = contents(targetSrc)
      const { named, whole } = clause(text)

      if (whole && targetOwn.esm && !targetOwn.hasDefault) {
        t.ok(false, `${name} default-imports ${spec}, which has no \`export default\`: Bare links it as missing`)
      }

      if (!named.length) continue

      if (targetOwn.esm) {
        for (const one of named) {
          t.ok(targetOwn.exports.has(one), `${name} imports ${one} from ${spec}, which exports it`)
        }

        continue
      }

      if (targetOwn.single) continue

      for (const one of named) {
        t.ok(targetOwn.cjsKeys.has(one), `${name} reads ${one} out of the CommonJS ${spec}, whose module.exports lists it`)
      }
    }
  }

  t.deepEqual([...seen].map((file) => path.relative(ROOT, file)).sort(), [
    'field-names.mjs',
    'spec/hrpc/index.js',
    'spec/hrpc/messages.js',
    'spec/hyperdb/index.js',
    'spec/hyperdb/messages.js',
    'stoker-address.js',
    'workers/blower-mode.mjs',
    'workers/lid-detect.mjs',
    'workers/main.mjs',
    'workers/stoker-server.js',
    'workers/stoker.js',
    'workers/store/index.mjs'
  ], 'the modules the worker links, walked by path and by require')
  t.ok(outside.every((edge) => {
    return edge.indexOf('node_modules') !== -1
  }), `the only edges leaving the app reach an installed library: ${outside.join(', ')}`)

  t.ok([...seen].every((file) => {
    return path.extname(file) === '.mjs' || path.extname(file) === '.js'
  }), 'no module of the worker graph relies on an extension Bare does not have a rule for')
})

// the second class only Bare's worker reports: a name a module CALLS without
// importing or declaring is a free identifier — a `ReferenceError` at the first
// poll, which no link check sees and, for the entry point, no linter either
// (the pinned eslint cannot parse the top-level awaits there). Every called
// bare name of every module of the graph has to resolve to an import or a
// declaration in the same file
function stripped (src) {
  let out = src.replace(/\/\*[\s\S]*?\*\//g, '')
  out = out.replace(/\/\/[^\n]*/g, '')

  return out.replace(/(['"`])(?:\\.|(?!\1)[\s\S])*?\1/g, ' ')
}

const reserved = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'new', 'delete', 'await', 'async', 'in', 'of', 'do', 'else', 'function', 'class', 'const', 'let', 'var', 'import', 'export', 'super', 'constructor', 'case', 'default'])
const global = new Set(['require', 'Number', 'String', 'Boolean', 'Array', 'Object', 'Date', 'Error', 'Promise', 'Map', 'Set', 'JSON', 'Math', 'Buffer', 'setTimeout', 'setInterval', 'clearInterval', 'clearTimeout', 'parseFloat', 'parseInt', 'isNaN', 'isFinite'])

function bound (src) {
  const names = new Set()
  for (const match of src.matchAll(/(?:^|\n)\s*(?:import|export)\s+([\s\S]*?)\s+from\s/g)) {
    const part = match[1].trim()
    if (part.startsWith('{')) {
      for (const entry of part.slice(1, -1).split(',')) {
        const bits = entry.trim().split(/\s+as\s+/)
        if (bits[0] && bits[0] !== '*') names.add(bits[bits.length - 1])
      }
    } else if (/^[A-Za-z_$][\w$]*$/.test(part)) names.add(part)
  }

  for (const match of src.matchAll(/\{([^}]*)\}\s*=\s*require/g)) {
    for (const entry of match[1].split(',')) {
      const bits = entry.trim().split(/\s+as\s+/)
      if (bits[0]) names.add(bits[bits.length - 1])
    }
  }

  for (const match of src.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1])
  for (const match of src.matchAll(/function\s*\*?\s*([A-Za-z_$][\w$]*)/g)) names.add(match[1])
  for (const match of src.matchAll(/(?:^|\n)\s*(?:async\s*\*?\s*|static\s+async\s*\*?\s*|static\s+)?([A-Za-z_$][\w$]*)\s*\(/gm)) names.add(match[1])

  return names
}

function unresolved (src) {
  const clean = stripped(src)
  const hold = bound(clean)
  const missing = []

  for (const match of clean.matchAll(/(?<![\w.$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = match[1]
    if (hold.has(name) || reserved.has(name) || global.has(name)) continue
    if (missing.indexOf(name) === -1) missing.push(name)
  }

  return missing
}

test('a called name without an import or declaration is reported', async (t) => {
  const bad = `
import { Store } from './store/index.mjs'

async function read (rows) {
  return rows.map ((row) => store.set (lidOpenSensorFromKey (row.key), null))
}
`

  t.deepEqual(unresolved(bad), ['lidOpenSensorFromKey'], 'the checker sees the free identifier, not the comment prose beside it')

  const fine = `
import { Store } from './store/index.mjs'

async function read (rows) {
  return rows.map ((row) => Store.set (row.key, null))
}
`

  t.deepEqual(unresolved(fine), [], 'and a name the module does import resolves clean')

  const classed = `
class Stoker extends EventEmitter {
  static isAcceptedWrite (html) {
    return html.indexOf(ACCEPTED_WRITE_MARKER) !== -1
  }

  async setTarget (sensorId, target) {
    await this.post({ ['ta' + sensorId]: target })
  }
}
`

  t.deepEqual(unresolved(classed), [], 'and a `static` class member binds its own name, the way every other class member of a CommonJS module does')
})

test('every name the worker modules call resolves', async (t) => {
  const found = []
  for (const module of [
    'field-names.mjs',
    'spec/hrpc/index.js',
    'spec/hrpc/messages.js',
    'spec/hyperdb/index.js',
    'spec/hyperdb/messages.js',
    'stoker-address.js',
    'workers/blower-mode.mjs',
    'workers/lid-detect.mjs',
    'workers/main.mjs',
    'workers/stoker-server.js',
    'workers/stoker.js',
    'workers/store/index.mjs'
  ]) {
    const missing = unresolved(read(path.join(ROOT, module)))
    if (missing.length) found.push(`${module}: ${missing.join(', ')}`)
  }

  t.deepEqual(found, [], 'no module of the worker graph calls a name it neither imports nor declares')
})
