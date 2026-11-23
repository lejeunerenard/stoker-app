// what the app connects to is the address the user typed, and the poll is a
// request to that host, so anything that is not a `dotted quad[:port]` address
// never reaches a request
module.exports = {
  stokerAddress: function (ip) {
    if (typeof ip !== 'string') return false

    return /^(\d{1,3}\.){3}\d{1,3}(:\d{1,5})?$/.test(ip)
  }
}
