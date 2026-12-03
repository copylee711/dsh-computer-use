import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { helperSourceFiles, helperSourcePath } from '../src/helper-client.js'
import { name } from '../src/index.js'
import { DEFAULTS, resolveConfig } from '../src/settings.js'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name: string; files: string[]; publishConfig?: { access?: string } }

describe('packaging', () => {
  it('publishes publicly under the plugin name', () => {
    expect(pkg.name).toBe(name)
    expect(pkg.publishConfig?.access).toBe('public')
    expect(readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')).toContain(pkg.name)
  })
  it('ships the modular helper sources that the runtime compiles', () => {
    expect(pkg.files).toContain('helper/*.cs')
    expect(pkg.files).toContain('helper/host.ps1')
    expect(pkg.files).toContain('lib/native-worker.js')
    expect(pkg.files).toContain('helper/deepseek-white.png')
    expect(pkg.files).toContain('extension/**/*')
    expect(pkg.files).not.toContain('host/browser-host.mjs') // the host is the helper exe now
    expect(existsSync(helperSourcePath())).toBe(true)
    const files = helperSourceFiles()
    expect(files.length).toBeGreaterThanOrEqual(7)
    for (const f of files) expect(existsSync(f)).toBe(true)
  })
  it('keeps every helper module within C# 5 (in-box csc)', () => {
    for (const file of helperSourceFiles()) {
      const source = readFileSync(file, 'utf8')
      expect(source, file).not.toMatch(/\$"/)
      expect(source, file).not.toMatch(/\?\.[A-Za-z]/)
    }
  })
})

const clientBundle = new URL('../lib/client.js', import.meta.url)

describe('client bundle', () => {
  it.skipIf(!existsSync(clientBundle))('registers under the package name', () => {
    expect(readFileSync(clientBundle, 'utf8').slice(0, 200)).toContain(`id: "${pkg.name}"`)
  })
})

describe('settings', () => {
  it('fills defaults and unwraps volatile refs', () => {
    expect(resolveConfig({})).toEqual(DEFAULTS)
    expect(resolveConfig({ jpegQuality: { get: () => 55 } }).jpegQuality).toBe(55)
  })
  it('clamps out-of-range numbers and rejects bad enums', () => {
    const s = resolveConfig({ settleMs: 99_999, accessMode: 'nope', hostWindow: 'float' })
    expect(s.settleMs).toBe(5000)
    expect(s.accessMode).toBe('per-app')
    expect(s.hostWindow).toBe('pet')
  })
  it('maps the old minimizeHostWindow switch to hostWindow', () => {
    expect(resolveConfig({ minimizeHostWindow: true }).hostWindow).toBe('minimize')
    expect(resolveConfig({ minimizeHostWindow: true, hostWindow: 'keep' }).hostWindow).toBe('keep')
  })
})
