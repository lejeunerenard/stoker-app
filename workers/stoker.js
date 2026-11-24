const { EventEmitter } = require('events')
const querystring = require('querystring')
const http = require('http')

const ACCEPTED_WRITE_MARKER = 'Completed setting new configuration'

class Stoker extends EventEmitter {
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
      throw e
    })
  }

  // the stoker's form takes every field at once, so a batch of probe targets is
  // one POST rather than one per probe: `sensorId -> target`
  async setTargets (targets) {
    const form = {}
    for (const sensorId of Object.keys(targets)) {
      form['ta' + sensorId] = targets[sensorId]
    }

    await this.post(form)
  }

  close () {
    clearInterval(this._pollInterval)
    this.closed = true
  }
}
module.exports = Stoker
