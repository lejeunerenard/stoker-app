const Stoker = require('./stoker')
const { stokerAddress } = require('../stoker-address')
const { EventEmitter } = require('events')

class StokerServer extends EventEmitter {
  constructor () {
    super()

    this.stoker = null
    this.wss = null
    this.pollPeriod = 5 * 1000

    this.on('stoker:setip', (ip) => {
      // the stoker is POSTed to, so an address the user typed is not a licence
      // to connect wherever it points: anything but a `dotted quad[:port]` never
      // becomes a request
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
        if (e.code === 'EHOSTUNREACH' || e.code === 'EHOSTDOWN' || e.code === 'ETIMEDOUT' || e.code === 'ECONNABORTED' || e.code === 'ECONNREFUSED' || e.code === 'ENOTFOUND' || e.code === 'ERR_INVALID_URL') {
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
