const net = require('node:net')
const { syncBuiltinESMExports } = require('node:module')
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const options = net._normalizeArgs(Array.isArray(args[0]) ? args[0] : args)[0]
  if (options.path ? !options.path.startsWith(process.env.HOME+'/../socket/') && !options.path.startsWith(require('node:path').resolve(process.env.HOME,'../socket')+'/') :
    !['localhost','::1','127.0.0.1'].includes(options.host || 'localhost')) throw Error('NETWORK_FORBIDDEN')
  return connect.apply(this,args)
}
syncBuiltinESMExports()
