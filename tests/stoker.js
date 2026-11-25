const test = require('tape')
const Stoker = require('../workers/stoker')
const { default: MockStokerII, submit } = require('mock-rocks-bbq-stokerii')
const querystring = require('querystring')
const { setTimeout } = require('timers/promises')
const http = require('http')
const net = require('net')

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
      high: 250,
      blower: BLOWER_ID,
      current: { type: 'fixed', value: 73 }
    }
  ], [
    { id: BLOWER_ID, name: 'Firebox' }
  ])
}

const refusing = (status, page) => {
  const server = http.createServer((request, response) => {
    request.on('data', () => {})
    request.on('end', () => {
      response.statusCode = status
      response.end(page)
    })
  })

  return server
}

const DEVICE = {
  stoker: {
    version: '11.0.2.1',
    sensors: [
      {
        id: PROBE_ID,
        name: 'Meat_Probe',
        al: 0,
        ta: 165.0,
        th: 155.0,
        tl: 32.0,
        tc: 64.8,
        blower: null
      }
    ],
    blowers: [
      {
        id: BLOWER_ID,
        name: 'Firebox',
        on: 1
      }
    ]
  }
}

const answering = (payload) => {
  const server = net.createServer((socket) => {
    let answered = false
    socket.on('data', (chunk) => {
      if (answered) return

      answered = true
      socket.write('HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n')
      socket.write(JSON.stringify(payload))
      socket.end()
    })
  })

  return server
}

const silent = () => {
  const server = net.createServer()

  return server
}

const posting = (page, captured) => {
  const server = net.createServer((socket) => {
    let request = ''
    socket.on('data', (chunk) => {
      request += chunk.toString()

      const head = request.indexOf('\r\n\r\n')
      if (head === -1) return

      const announced = request.match(/content-length:\s*(\d+)/i)
      if (announced === null) return

      if (Buffer.byteLength(request) - head - 4 < Number(announced[1])) return

      captured.push(request)
      socket.write('HTTP/1.0 200 OK')
      socket.write('\r\nContent-Type: text/html\r\n\r\n')
      socket.write(page)
      socket.end()
    })
  })

  return server
}

const watching = (s) => {
  const watched = { polls: [], errors: [], posts: [] }
  s.on('data', (data) => {
    watched.polls.push(data)
  })
  s.on('error', (e) => {
    watched.errors.push(e)
  })
  s.on('post', (form) => {
    watched.posts.push(form)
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

  t.test('isAcceptedWrite', (t) => {
    t.ok(Stoker.isAcceptedWrite('<H1>Completed setting new configuration.</H1>'), 'the completion page the device answers a taken write with carries the marker')
    t.is(Stoker.isAcceptedWrite('woops'), false, 'an error page is not a taken write')
    t.is(Stoker.isAcceptedWrite(''), false, 'an empty page is not a taken write')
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

  t.test('write', async (t) => {
    const server = newMock().listen(3339, '127.0.0.1')
    const s = new Stoker('127.0.0.1:3339', 60 * 1000)
    const watched = watching(s)

    await s.post({ ['ta' + PROBE_ID]: 250 })

    t.deepEquals(watched.posts, [{ ['ta' + PROBE_ID]: 250 }], 'the taken write says the form it posted')
    t.is(watched.polls.length, 0, 'a write posts, it does not poll')

    await s.getData()
    const probe = watched.polls[0].stoker.sensors[0]
    t.is(probe.ta, 250, 'the next poll reports the ta the write set')
    t.is(probe.th, 250, 'the write touched only ta: the probe keeps its own window')
    t.is(probe.tl, 32, 'and its floor')

    await s.post({ ['ta' + PROBE_ID]: 31 })
    await s.getData()
    const offProbe = watched.polls[1].stoker.sensors[0]
    t.is(offProbe.ta, 31, 'a ta under the reported floor is taken the same way')
    t.is(watched.polls[1].stoker.blowers[0].on, 0, 'and the mock derives the blower off from it')

    s.close()
    server.close()
    t.end()
  })

  t.test('write refused', async (t) => {
    let rejected = null

    const refused = refusing(500, 'woops').listen(3340, '127.0.0.1')
    const s = new Stoker('127.0.0.1:3340', 60 * 1000)
    const watched = watching(s)

    try {
      await s.setTargets({ [PROBE_ID]: 250 })
    } catch (err) {
      rejected = err
    }

    t.ok(rejected !== null, 'a write the stoker refused rejects so the caller can retry it')
    t.ok(rejected.message.indexOf('refused the write') !== -1, 'and says it was the status that refused it')
    t.is(watched.errors.length, 1, 'the failure is said once on the error channel')
    t.is(watched.posts.length, 0, 'a refused write is never announced as taken')

    s.close()
    refused.close()

    let unaccepted = null

    const ignored = refusing(200, 'the stoker shook its head').listen(3341, '127.0.0.1')
    const quiet = new Stoker('127.0.0.1:3341', 60 * 1000)
    const unwatched = watching(quiet)

    try {
      await quiet.setTargets({ [PROBE_ID]: 250 })
    } catch (err) {
      unaccepted = err
    }

    t.ok(unaccepted !== null, 'a 200 page without the completion marker rejects too: the device sends no status for a write')
    t.ok(unaccepted.message.indexOf('did not accept the configuration') !== -1, 'and says the page was not the completion page')
    t.is(unwatched.errors.length, 1, 'said once')
    t.is(unwatched.posts.length, 0, 'never announced as taken')

    quiet.close()
    ignored.close()
    t.end()
  })

  t.test('batch', async (t) => {
    const SECOND = '5D000012BCE31031'
    const mock = new MockStokerII([
      {
        id: PROBE_ID,
        name: 'Meat_Probe',
        target: 165,
        low: 32,
        blower: BLOWER_ID,
        current: { type: 'fixed', value: 73 }
      },
      {
        id: SECOND,
        name: 'Brisket',
        target: 165,
        low: 32,
        blower: BLOWER_ID,
        current: { type: 'fixed', value: 90 }
      }
    ], [
      { id: BLOWER_ID, name: 'Firebox' }
    ])

    const server = mock.listen(3342, '127.0.0.1')
    const s = new Stoker('127.0.0.1:3342', 60 * 1000)
    const watched = watching(s)

    await s.setTargets({ [PROBE_ID]: 31, [SECOND]: 31 })

    t.is(watched.posts.length, 1, 'the whole batch of probe targets is one POST: the form takes every field at once')
    t.is(Object.keys(watched.posts[0]).length, 2, 'and that POST carries both probes of the blower')
    t.deepEqual(watched.posts[0], { ['ta' + PROBE_ID]: 31, ['ta' + SECOND]: 31 }, 'the posted form is a field per probe')

    await s.getData()
    const report = watched.polls[0].stoker
    t.is(report.sensors[0].ta, 31, 'the next poll reports the first probe at the batch value')
    t.is(report.sensors[1].ta, 31, 'and the second at the same value: both were written by the one POST')
    t.is(report.blowers[0].on, 0, 'the blower is only still because both of its probes moved: a one-probe write would not have been enough')

    s.close()
    server.close()
    t.end()
  })

  t.test('no content length', async (t) => {
    const server = answering(DEVICE).listen(3343, '127.0.0.1')
    const s = new Stoker('127.0.0.1:3343', 60 * 1000)
    const watched = watching(s)

    await s.getData()

    t.is(watched.polls.length, 1, 'an answer with no content length yields one poll')
    t.is(watched.errors.length, 0, 'and its body is not read as empty')
    t.is(watched.polls[0].stoker.version, '11.0.2.1', 'the payload that arrived is the device payload')
    t.is(watched.polls[0].stoker.sensors[0].tc, 64.8, 'as is the probe in it')
    t.is(watched.polls[0].stoker.sensors[0].blower, null, 'as is a probe that is on no blower')
    t.is(watched.polls[0].stoker.blowers[0].on, 1, 'and the blower the device says is running')

    s.close()
    server.close()
    t.end()
  })

  t.test('write framing', async (t) => {
    const captured = []
    const server = posting(submit, captured).listen(3346, '127.0.0.1')
    const s = new Stoker('127.0.0.1:3346', 15 * 60 * 1000)
    const watched = watching(s)

    const form = { [PROBE_ID]: 250 }

    await s.setTargets(form)

    const announced = captured[0].match(/content-length:\s*(\d+)/i)
    t.ok(announced !== null, 'the form is announced with its length')
    t.is(Number(announced[1]), Buffer.byteLength(querystring.stringify({ [`ta${PROBE_ID}`]: 250 })), 'and that length is the bytes of the form, not its characters')
    t.is(captured[0].toLowerCase().indexOf('transfer-encoding'), -1, 'and the body is not chunked, which the device cannot read')
    t.ok(captured[0].indexOf(querystring.stringify({ [`ta${PROBE_ID}`]: 250 })) !== -1, 'as is the whole form behind the announcement')
    t.is(watched.posts.length, 1, 'and the write is taken on that framing')

    s.close()
    server.close()
    t.end()
  })

  t.test('timeout', async (t) => {
    const server = silent().listen(3344, '127.0.0.1')
    const s = new Stoker('127.0.0.1:3344', 15 * 60 * 1000)
    const watched = watching(s)

    const errored = new Promise((resolve) => s.on('error', resolve))
    s.getData()
    const err = await Promise.race([errored, setTimeout(20000, null)])

    t.ok(err !== null, 'an answer that never arrives is said on the error channel')
    t.is(err.name, 'TimeoutError', 'as a timeout both fetch runtimes raise')
    t.is(watched.polls.length, 0, 'and no poll is made up for it')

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
