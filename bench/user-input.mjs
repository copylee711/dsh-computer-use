// A stand-in for the user's own hands in the benches: real mouse and keyboard
// input through SendInput, but without the plugin's marker, so the plugin sees
// it the way it sees the person at the computer (user_action events, pauses).
// Coordinates are physical pixels, like the helper's.
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'

const SIZE = 40
const MOVE = 0x0001, LEFTDOWN = 0x0002, LEFTUP = 0x0004, WHEEL = 0x0800, ABSOLUTE = 0x8000, VIRTUALDESK = 0x4000

export async function makeUser(helper) {
  const { findKoffi } = await import('../lib/types/native/koffi-path.js')
  const koffi = createRequire(import.meta.url)(findKoffi())
  const user32 = koffi.load('user32.dll')
  const SendInput = user32.func('uint32_t __stdcall SendInput(uint32_t count, void *inputs, int size)')
  const MapVirtualKeyW = user32.func('uint32_t __stdcall MapVirtualKeyW(uint32_t code, uint32_t type)')
  const displays = await helper.call('displays')
  const vx = Math.min(...displays.map(d => d.x)), vy = Math.min(...displays.map(d => d.y))
  const vw = Math.max(...displays.map(d => d.x + d.width)) - vx, vh = Math.max(...displays.map(d => d.y + d.height)) - vy

  const mouse = (flags, data = 0, x = 0, y = 0) => {
    const b = Buffer.alloc(SIZE)
    b.writeUInt32LE(0, 0)
    b.writeInt32LE(x, 8); b.writeInt32LE(y, 12)
    b.writeUInt32LE(data >>> 0, 16)
    b.writeUInt32LE(flags, 20)
    return b
  }
  const key = (vk, up) => {
    const b = Buffer.alloc(SIZE)
    b.writeUInt32LE(1, 0)
    b.writeUInt16LE(vk, 8)
    b.writeUInt16LE(MapVirtualKeyW(vk, 0), 10)
    b.writeUInt32LE(up ? 0x2 : 0, 12)
    return b
  }
  const unicode = (unit, up) => {
    const b = Buffer.alloc(SIZE)
    b.writeUInt32LE(1, 0)
    b.writeUInt16LE(unit, 10)
    b.writeUInt32LE(0x4 | (up ? 0x2 : 0), 12)
    return b
  }
  const send = inputs => { SendInput(inputs.length, Buffer.concat(inputs), SIZE) }
  const norm = (x, y) => [Math.round((x - vx) * 65535 / Math.max(1, vw - 1)), Math.round((y - vy) * 65535 / Math.max(1, vh - 1))]
  let at = { x: vx + vw / 2, y: vy + vh / 2 }

  const user = {
    /** Glide the pointer there in a few steps, like a hand would. */
    async move(x, y, ms = 180) {
      const steps = 8
      const from = at
      for (let i = 1; i <= steps; i++) {
        const [nx, ny] = norm(from.x + (x - from.x) * i / steps, from.y + (y - from.y) * i / steps)
        send([mouse(MOVE | ABSOLUTE | VIRTUALDESK, 0, nx, ny)])
        await sleep(ms / steps)
      }
      at = { x, y }
    },
    async click(x, y) {
      await user.move(x, y)
      send([mouse(LEFTDOWN)]); await sleep(70); send([mouse(LEFTUP)])
      await sleep(120)
    },
    /** Type text at a person's pace (cps characters a second). */
    async type(text, cps = 8) {
      for (const ch of text) {
        if (ch === '\n') { send([key(0x0D, false)]); send([key(0x0D, true)]) }
        else for (let i = 0; i < ch.length; i++) { send([unicode(ch.charCodeAt(i), false)]); send([unicode(ch.charCodeAt(i), true)]) }
        await sleep(1000 / cps)
      }
    },
    /** Press a key by virtual-key code, with optional modifier codes held. */
    async press(vk, mods = []) {
      send(mods.map(m => key(m, false)))
      send([key(vk, false)]); await sleep(40); send([key(vk, true)])
      send([...mods].reverse().map(m => key(m, true)))
      await sleep(80)
    },
    async wheel(x, y, notches) {
      await user.move(x, y)
      for (let i = 0; i < Math.abs(notches); i++) { send([mouse(WHEEL, notches > 0 ? -120 : 120)]); await sleep(60) }
    },
  }
  return user
}
