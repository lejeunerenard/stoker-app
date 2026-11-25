const test = require('tape')
const { EventEmitter } = require('events')
const StokerServer = require('../workers/stoker-server')
const { setTimeout } = require('timers/promises')
const net = require('net')

test('Stoker server', (t) => {
  t.test('constructor', (t) => {
    const ss = new StokerServer()
    t.ok(ss instanceof EventEmitter)
    t.end()
  })

  t.test('events', (t) => {
    t.test('setip', (t) => {
      const ip = '123.123.123.123'
      const ss = new StokerServer()
      ss.emit('stoker:setip', ip)
      t.equal(ss.stoker.ip, ip, 'ip is set')
      const firstStoker = ss.stoker

      const ip2 = '1.2.3.4'
      ss.emit('stoker:setip', ip2)
      t.equal(ss.stoker.ip, ip2, 'new ip is set')
      const secondStoker = ss.stoker
      t.notEqual(firstStoker, secondStoker, 'second ip event creates different stoker')
      t.ok(firstStoker.closed, 'first stoker was closed automatically')

      firstStoker.close()
      secondStoker.close()
      t.end()
    })
  })

  t.test('unreachable', async (t) => {
    const ss = new StokerServer()
    const errors = []

    ss.on('stoker:error', (e) => {
      errors.push(e)
    })

    const notFound = new Promise((resolve) => ss.on('stoker:not-found', () => resolve(true)))

    ss.emit('stoker:setip', '127.0.0.1:65535')

    const announced = await Promise.race([notFound, setTimeout(20000, false)])

    t.ok(announced, 'an unreachable grill is reported as not found')
    t.is(errors.length, 0, 'and not as an error the user has to read')

    ss.close()
    t.end()
  })

  t.test('hung', async (t) => {
    const server = net.createServer()
    server.listen(3347, '127.0.0.1')

    const ss = new StokerServer()
    const errors = []

    ss.on('stoker:error', (e) => {
      errors.push(e)
    })

    const notFound = new Promise((resolve) => ss.on('stoker:not-found', () => resolve(true)))

    ss.emit('stoker:setip', '127.0.0.1:3347')

    const announced = await Promise.race([notFound, setTimeout(30000, false)])

    t.ok(announced, 'a grill that never answers is reported as not found')
    t.is(errors.length, 0, 'and not as an error the user has to read')

    ss.close()
    server.close()
    t.end()
  })
})
