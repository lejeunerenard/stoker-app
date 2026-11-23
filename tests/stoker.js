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
  const watched = { polls: [], posts: [], errors: [] }
  s.on('data', (data) => {
    watched.polls.push(data)
  })
  s.on('post', (form) => {
    watched.posts.push(form)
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

  t.test('setBlower', async (t) => {
    const server = newMock().listen(3339, '127.0.0.1')
    const s = new Stoker('127.0.0.1:3339', 60 * 1000)
    const watched = watching(s)

    await s.getData()
    t.is(watched.polls[0].stoker.blowers[0].on, 1, 'the blower runs while its probe is under target')

    await s.setBlower(false, [PROBE_ID])
    t.is(watched.posts.length, 1, 'the write went out as one post')
    t.is(watched.posts[0]['sw' + PROBE_ID], 'None', 'the probe switch is posted as a form body key')

    await s.getData()
    t.is(watched.polls[1].stoker.blowers[0].on, 0, 'unassigning the probe stops the blower')

    t.is(watched.errors.length, 0, 'no write failed')

    s.close()
    server.close()
    t.end()
  })

  t.test('setTarget', async (t) => {
    const server = newMock().listen(3340, '127.0.0.1')
    const s = new Stoker('127.0.0.1:3340', 60 * 1000)
    const watched = watching(s)

    await s.getData()
    t.is(watched.polls[0].stoker.sensors[0].ta, 165, 'the probe starts at its own target')

    await s.setTarget(PROBE_ID, 31)
    t.is(watched.posts.length, 1, 'the write went out as one post')
    t.is(watched.posts[0]['ta' + PROBE_ID], 31, 'steering posts the probe target as a form body key')

    await s.getData()
    t.is(watched.polls[1].stoker.sensors[0].ta, 31, 'the stoker took the written target')
    t.is(watched.polls[1].stoker.blowers[0].on, 0, 'a target under the reading stops the blower')

    await s.setTarget(PROBE_ID, 200)
    await s.getData()
    t.is(watched.polls[2].stoker.blowers[0].on, 1, 'a target over the reading runs it again')

    t.is(watched.errors.length, 0, 'no write failed')

    s.close()
    server.close()
    t.end()
  })

  t.test('setTarget rejects an unwritten stoker', async (t) => {
    const s = new Stoker('127.0.0.1:3341', 60 * 1000)
    const watched = watching(s)

    let error = null
    try {
      await s.setTarget(PROBE_ID, 31)
    } catch (err) {
      error = err
    }

    t.ok(error, 'a write no stoker took rejects so the caller can retry')
    t.is(error.code, 'ECONNREFUSED', 'the rejection is the failed request')
    t.ok(watched.errors.length, 'it still surfaced as an error event')
    t.is(watched.posts.length, 0, 'nothing is reported accepted for a failed write')

    s.close()
    t.end()
  })

  t.test('a write the stoker did not take rejects', async (t) => {
    const stub = require('http').createServer((request, response) => {
      request.on('data', () => {})
      request.on('end', () => {
        response.statusCode = 200
        response.end('<H1>the stoker did not take it</H1>')
      })
    })
    stub.listen(3342, '127.0.0.1')

    const s = new Stoker('127.0.0.1:3342', 60 * 1000)
    const watched = watching(s)

    let error = null
    try {
      await s.setTarget(PROBE_ID, 31)
    } catch (err) {
      error = err
    }

    t.ok(error, 'a reply the stoker does not accept rejects')
    t.ok(error.message.indexOf('did not accept') !== -1, 'the reply itself is what the message carries')
    t.ok(watched.errors.length, 'it surfaced as an error event')
    t.is(watched.posts.length, 0, 'a reply without the accepted page is not an accepted write')

    s.close()
    stub.close()
    t.end()
  })

  t.test('accepted write page', (t) => {
    const mock = require('mock-rocks-bbq-stokerii')
    t.ok(Stoker.isAcceptedWrite(mock.submit), 'the device answers with its own page')
    t.ok(!Stoker.isAcceptedWrite('<H1>the stoker did not take it</H1>'), 'anything else is not acceptance')
    t.end()
  })
})
