const Stoker = require('./stoker')
const { stokerAddress } = require('../stoker-address')
const { EventEmitter } = require('events')

const NOT_FOUND_CODES = [
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ETIMEDOUT',
  'ERR_INVALID_URL',
  'NETWORK_ERROR'
]

const NOT_FOUND_NAMES = ['AbortError', 'TimeoutError']

const unreachable = function (e) {
  const seen = new WeakSet()

  while (e !== null && e !== undefined) {
    if (typeof e !== 'object') return false
    if (seen.has(e)) return false

    seen.add(e)

    if (typeof e.code === 'string' && NOT_FOUND_CODES.indexOf(e.code) !== -1) return true
    if (NOT_FOUND_NAMES.indexOf(e.name) !== -1) return true

    e = e.cause
  }

  return false
}

class StokerServer extends EventEmitter {
  constructor () {
    super()

    this.stoker = null
    this.wss = null
    this.pollPeriod = 5 * 1000

    this.on('stoker:setip', (ip) => {
      // the address the user typed is the one a poll is fetched from, so
      // anything but a `dotted quad[:port]` never becomes a request
      if (!stokerAddress(ip)) {
        this.emit('stoker:error', {
          message: `Stoker ip ${ip} is not an address`
        })

        return
      }

      if (this.stoker) this.stoker.close()

      this.stoker = new Stoker(ip, this.pollPeriod)

      this.stoker.on('temp', (data) => {
        console.log(data.name + ' : ' + data.temperature)
      })

      this.stoker.on('data', (data) => {
        this.emit('data', data)
      })

      this.stoker.on('error', (e) => {
        // the address is validated before a stoker is built, so a refused
        // connection is what an unreachable grill reports
        if (unreachable(e)) {
          this.emit('stoker:not-found')
        } else {
          this.emit('stoker:error', {
            message: e && e.message ? e.message : String(e)
          })
        }
      })
    })
  }

  close () {
    if (this.stoker) this.stoker.close()
  }
}

module.exports = StokerServer
