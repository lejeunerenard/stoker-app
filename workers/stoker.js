const { EventEmitter } = require('events')
const querystring = require('querystring')
const http = require('http')

// what the stoker's own page says when it took a write: without seeing this
// there is no knowing the device accepted the configuration
const ACCEPTED_WRITE_MARKER = 'Completed setting new configuration'

class Stoker extends EventEmitter {
  // the page the stoker answers a taken write with, from its own web UI: the
  // device sends no status for configuration, so this wording is what says the
  // write was taken, and it is pinned against the page the device sends
  static isAcceptedWrite (html) {
    return html.indexOf(ACCEPTED_WRITE_MARKER) !== -1
  }

  constructor (ip, pollPeriod = 5 * 1000) {
    super()
    this.ip = ip
    this.state = {}
    this.closed = false

    this.on('data', (data) => {
      if (data.stoker.sensors) {
        for (const sensor of data.stoker.sensors) {
          this.emit('temp', {
            name: sensor.name,
            temperature: sensor.tempCurrent
          })
        }
      }
    })

    this._pollInterval = null
    this.pollData(pollPeriod)
  }

  async getData () {
    const response = await new Promise((resolve, reject) => {
      http.request('http://' + this.ip + '/stoker.json?version=true',
        { responseType: 'json' })
        .setTimeout(5 * 1000)
        .on('response', (res) => {
          // TODO Handle real error HTTP status codes from stoker
          // Currently the error handling is mock-rocks-bbq-stokerii specific
          let json = ''
          res
            .on('data', (chunk) => {
              json += chunk.toString()
            })
            .on('end', () => {
              let data
              try {
                data = JSON.parse(json)
              } catch (err) {
                reject(err)
                return
              }
              if (res.statusCode !== 200) {
                reject(data.error)
              } else {
                resolve(data)
              }
            })
        })
        .on('error', (e) => reject(e))
        .end()
    }).catch((e) => {
      this.emit('error', e)
    })
    if (!response) return

    this.state = response

    const data = Object.assign({}, response, { timestamp: (new Date()).toISOString() })
    if (data.stoker.sensors) {
      for (let i = 0; i < data.stoker.sensors.length; i++) {
        data.stoker.sensors[i].tempTarget = data.stoker.sensors[i].ta
        data.stoker.sensors[i].tempCurrent = data.stoker.sensors[i].tc
      }
    }
    this.emit('data', data)
  }

  pollData (period) {
    clearInterval(this._pollInterval)
    this._pollInterval = setInterval(this.getData.bind(this), period)
  }

  // the stoker's own web UI configures it with a form body, so writes go the
  // same way: keys are a field plus the entity id the stoker gave it
  async post (form) {
    const body = querystring.stringify(form)

    return await new Promise((resolve, reject) => {
      http.request('http://' + this.ip + '/stoker.Post_Handler', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body)
        },
        responseType: 'text'
      })
        .setTimeout(5 * 1000)
        .on('response', (res) => {
          let html = ''
          res
            .on('data', (chunk) => {
              html += chunk.toString()
            })
            .on('end', () => {
              if (res.statusCode !== 200) {
                reject(new Error(`stoker refused the write: ${html}`))
              } else if (!Stoker.isAcceptedWrite(html)) {
                reject(new Error(`stoker did not accept the configuration: ${html}`))
              } else {
                this.emit('post', form)
                resolve()
              }
            })
        })
        .on('error', (e) => reject(e))
        .end(body)
    }).catch((e) => {
      this.emit('error', e)
      // writes reject as well as emitting: unlike a poll, a caller that steered
      // the stoker has to know the write did not land to retry it
      throw e
    })
  }

  // assign or unassign the blower a sensor drives: the stoker's own
  // `sw<id>` value, `None` leaves it unassigned
  async setBlower (on, sensorIds = [], blowerId) {
    if (!('stoker' in this.state)) {
      await this.getData()
    }

    if (!blowerId) {
      blowerId = this.state.stoker.blowers[0].id
    }

    const form = {}
    for (const sensorId of sensorIds) {
      form['sw' + sensorId] = on ? blowerId : 'None'
    }

    await this.post(form)
  }

  // steer the blower through the probe's target temp: the stoker runs a blower
  // while any probe set to it reads under its `ta`, so `ta` is the control
  // channel rather than the cook's target
  async setTarget (sensorId, target) {
    await this.post({ ['ta' + sensorId]: target })
  }

  close () {
    clearInterval(this._pollInterval)
    this.closed = true
  }
}
module.exports = Stoker
