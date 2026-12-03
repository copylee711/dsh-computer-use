// Native-messaging host of the DeepSeek Harness browser extension.
//
// The browser starts it (through browser-host.cmd, written at install time)
// and talks to it over stdio: each message is a 4-byte little-endian length
// and that many bytes of JSON. It relays those messages, as JSON lines, to the
// DSH plugin's named pipe, after both sides prove they hold the secret written
// at install time (an HMAC over each other's nonce), so neither a stranger's
// pipe nor a stranger's client is ever trusted.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const config = JSON.parse(readFileSync(join(here, 'host.json'), 'utf8'))
const secret = Buffer.from(readFileSync(join(here, 'secret.key'), 'utf8').trim(), 'hex')
const mac = nonce => createHmac('sha256', secret).update(nonce).digest('hex')
const same = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

let pipe = null
let trusted = false
let lastState = ''
let hello = null // the extension's hello, sent again on every (re)connect

function toExtension(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const head = Buffer.alloc(4)
  head.writeUInt32LE(body.length, 0)
  process.stdout.write(Buffer.concat([head, body]))
}

function state(next) {
  if (next === lastState) return
  lastState = next
  toExtension({ type: 'state', state: next })
}

function open() {
  trusted = false
  const nonce = randomBytes(16).toString('hex')
  let buffer = ''
  const socket = connect(config.pipe)
  socket.setEncoding('utf8')
  socket.on('connect', () => { pipe = socket })
  socket.on('data', chunk => {
    buffer += chunk
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      let message
      try { message = JSON.parse(line) } catch { continue }
      if (trusted) { toExtension(message); continue }
      if (message.type === 'challenge' && typeof message.nonce === 'string') {
        socket.write(`${JSON.stringify({ type: 'hello', mac: mac(message.nonce), nonce })}\n`)
      } else if (message.type === 'welcome' && same(message.mac, mac(nonce))) {
        trusted = true
        state('connected')
        if (hello) socket.write(`${JSON.stringify(hello)}\n`)
      } else {
        socket.destroy()
      }
    }
  })
  const lost = () => {
    if (pipe === socket) pipe = null
    trusted = false
    state('waiting')
    setTimeout(open, 2000)
  }
  socket.on('error', () => {})
  socket.on('close', lost)
}

let input = Buffer.alloc(0)
process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk])
  while (input.length >= 4) {
    const size = input.readUInt32LE(0)
    if (input.length < 4 + size) break
    const raw = input.subarray(4, 4 + size).toString('utf8')
    input = input.subarray(4 + size)
    let message
    try { message = JSON.parse(raw) } catch { continue }
    if (message.type === 'extension-hello') hello = message
    if (pipe && trusted) pipe.write(`${JSON.stringify(message)}\n`)
  }
})
// The browser closed the port: the extension was reloaded, or the browser quit.
process.stdin.on('end', () => process.exit(0))

state('waiting')
open()
