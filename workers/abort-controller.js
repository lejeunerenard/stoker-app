const AbortSignal = globalThis.AbortSignal

if (typeof AbortSignal !== 'function') throw new Error('AbortSignal is not available in this runtime')

module.exports = { AbortSignal }
