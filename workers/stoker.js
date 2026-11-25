const { EventEmitter } = require('events')
const querystring = require('querystring')
const fetch = require('#fetch')
const { AbortSignal } = require('#abort-controller')

const ACCEPTED_WRITE_MARKER = 'Completed setting new configuration'
const REQUEST_TIMEOUT = 5 * 1000
const MESSAGE_BODY_LIMIT = 200

class Stoker extends EventEmitter {
  static isAcceptedWrite (html) {
    return html.indexOf(ACCEPTED_WRITE_MARKER) !== -1
  }

  static async request (url, init = {}) {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT), redirect: 'manual' })

    return { status: res.status, body: await res.text() }
  }

  static refused (response, reason = null) {
    let detail = response.body
    try {
      const data = JSON.parse(response.body)
      if (data && data.error) detail = String(data.error)
    } catch {}

    if (detail === '') detail = `stoker returned ${response.status}`

    const err = new Error(reason === null
      ? detail.slice(0, MESSAGE_BODY_LIMIT)
      : `${reason}: ${detail.slice(0, MESSAGE_BODY_LIMIT)}`)
    err.statusCode = response.status

    return err
  }

  static unreadable (url, body, cause) {
    const err = new Error(`stoker at ${url} answered something that is not json: ${body.slice(0, MESSAGE_BODY_LIMIT)}`)
    err.cause = cause

    return err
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
    if (this.closed) return

    const url = `http://${this.ip}/stoker.json?version=true`

    let state
    try {
      const response = await Stoker.request(url)
      if (response.status !== 200) throw Stoker.refused(response)
      try {
        state = JSON.parse(response.body)
      } catch (err) {
        throw Stoker.unreadable(url, response.body, err)
      }
    } catch (err) {
      if (!this.closed) this.emit('error', err)

      return
    }

    if (this.closed) return

    this.state = state

    const data = Object.assign({}, state, { timestamp: (new Date()).toISOString() })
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
    const url = `http://${this.ip}/stoker.Post_Handler`

    const fields = {}
    for (const name of Object.keys(form)) {
      fields[name] = String(form[name])
    }
    const body = querystring.stringify(fields)

    try {
      const response = await Stoker.request(url, {
        method: 'POST',
        body: body,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': String(body.length)
        }
      })
      if (response.status !== 200) {
        throw Stoker.refused(response, 'stoker refused the write')
      }

      if (!Stoker.isAcceptedWrite(response.body)) {
        throw Stoker.refused(response, 'stoker did not accept the configuration')
      }

      if (this.closed) return

      this.emit('post', form)
    } catch (err) {
      if (!this.closed) this.emit('error', err)

      throw err
    }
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
