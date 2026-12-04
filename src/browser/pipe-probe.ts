/**
 * Is a named pipe ready to accept a client right now?
 *
 * Connecting to a pipe whose only instance is taken (another DSH window holds
 * the browser host) makes libuv wait for it with WaitNamedPipe(30 s) on a
 * worker thread. That wait cannot be cancelled and keeps the process from
 * exiting, so ask first with a 1 ms WaitNamedPipeW, which takes no instance.
 */
import { createRequire } from 'node:module'
import type * as KoffiModule from 'koffi'
import { findKoffi } from '../native/koffi-path.js'

let waitNamedPipe: ((name: string, timeoutMs: number) => number) | null | undefined

/** true: an instance is free; false: busy or no such pipe; undefined: can't tell (no koffi). */
export function pipeReady(path: string): boolean | undefined {
  if (process.platform !== 'win32') return undefined
  if (waitNamedPipe === undefined) {
    try {
      const koffiPath = findKoffi()
      if (!koffiPath) waitNamedPipe = null
      else {
        const koffi = createRequire(import.meta.url)(koffiPath) as typeof KoffiModule
        waitNamedPipe = koffi.load('kernel32.dll').func('int __stdcall WaitNamedPipeW(str16 name, uint32_t timeout)') as (name: string, timeoutMs: number) => number
      }
    } catch {
      waitNamedPipe = null
    }
  }
  if (!waitNamedPipe) return undefined
  try { return waitNamedPipe(path, 1) !== 0 } catch { return undefined }
}
