// The stoker is written to, not only read: what the app connects to is the
// address the user typed, and a POST carries the configuration that runs the
// blower, so anything that is not a `host:port` address never reaches a request
module.exports = {
  stokerAddress: function (ip) {
    if (typeof ip !== 'string') return false

    return /^(\d{1,3}\.){3}\d{1,3}(:\d{1,5})?$/.test(ip)
  }
}
