const test = require('tape')
const Stoker = require('../workers/stoker')
const { default: MockStokerII } = require('mock-rocks-bbq-stokerii')
const { setTimeout } = require('timers/promises')

const PROBE_ID = '5D000012BCE31030'
const BLOWER_ID = '500000002BEE5C3A'

// the mock is the device: a probe report carries its own `ta`, and the blower
// `on` flag is derived from the probes assigned to it, never sent by it
const newMock = () => {
  return new MockStokerII([
    {
      id: PROBE_ID,
      name: 'Meat_Probe',
      target: 165,
      low: 32,
      blower: BLOWER_ID,
      current: { type: 'fixed', value: 73 }
    }
  ], [
    { id: BLOWER_ID, name: 'Firebox' }
  ])
}

const watching = (s) => {
  const watched = { polls: [], errors: [] }
  s.on('data', (data) => {
    watched.polls.push(data)
  })
  s.on('error', (e) => {
    watched.errors.push(e)
  })
  return watched
}

test('Stoker', (t) => {
  t.test('constructor', (t) => {
    const s = new Stoker('127.0.0.1')
    t.equal(s.ip, '127.0.0.1', 'accepts ip in constructor')
    s.close()
    t.end()
  })

  t.test('data', async (t) => {
    const server = newMock().listen(3337, '127.0.0.1')
    const s = new Stoker('127.0.0.1:3337', 1000)
    const watched = watching(s)

    await setTimeout(1.5 * 1000)

    t.ok(watched.polls.length, 'polled the stoker on its interval')
    t.ok(watched.errors.length === 0, 'polling it raised no error')

    s.close()
    server.close()
    t.end()
  })

  t.test('empty', async (t) => {
    const server = new MockStokerII([], []).listen(3338, '127.0.0.1')
    const s = new Stoker('127.0.0.1:3338', 60 * 1000)
    const watched = watching(s)

    await s.getData()

    t.is(watched.polls.length, 1, 'a direct fetch emits one poll')
    t.deepEquals(watched.polls[0].stoker, { sensors: null, blowers: [] }, 'no probes reports null sensors')

    s.close()
    server.close()
    t.end()
  })
})
