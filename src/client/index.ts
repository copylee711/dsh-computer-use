/**
 * Browser half: the "电脑控制" (Computer use) section in Settings. It reads the
 * plugin's own Loader entry through `remote.settings.describe()` and writes
 * with `remote.settings.mutate()`; every field is volatile, so a save reaches
 * the next action without a restart. Live status and the overlay preview come
 * from the host routes in ../routes.ts.
 */
import * as React from 'react'
import { compactLimits, describeScreenshotSize, type ScreenshotSizeInfo } from '../coords.js'
import { DEFAULTS, ENTRY_ID, resolveConfig } from '../settings.js'
import type { Settings, WorkMode } from '../computer.js'
import { ACCENT, ACCENT_INK, AccentPicker, installAccent } from './accent.js'
import { createComposerPill } from './composer-pill.js'
import { registerNavIcon } from './nav-icon.js'
import { Select, selectCss } from './select.js'
import { SkillsCard } from './skills-card.js'
import { registerWindowReferenceSource } from './window-refs.js'

const STATUS_ROUTE = '/api/dsh-computer-use/status'
const SCREENSHOTS_ROUTE = '/api/dsh-computer-use/screenshots'
const SCREENSHOTS_CLEAN_ROUTE = '/api/dsh-computer-use/screenshots/clean'
const DIAGNOSTICS_ROUTE = '/api/dsh-computer-use/diagnostics'
const UPDATE_ROUTE = '/api/dsh-computer-use/update'
const EXTENSION_ROUTE = '/api/dsh-computer-use/browser-extension'

interface UpdateCheckState {
  ok?: boolean
  current: string
  latest?: string
  hasUpdate: boolean
  source?: string
  error?: string
}

interface CacheStats { ok: boolean; error?: string; count: number; bytes: number; orphans: number; orphanBytes: number; removed?: number }

const mb = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`
const PREVIEW_ROUTE = '/api/dsh-computer-use/preview'

type RemoteResult<T> = { ok: true; value: T } | { ok: false; error: { code?: string; message: string } }
interface NamespaceView { ns: string; value: unknown; revision: number }

/** DSH's workspace navigation: opens a blank session with a prompt in the composer, unsent. */
interface UiWorkspace {
  startSession(workspaceId?: string, options?: { prompt?: string; whenDraftExists?: 'replace' | 'append' | 'keep' }): void
}

/** Set while DSH provides uiWorkspace (older builds do not). */
let uiWorkspace: UiWorkspace | undefined

/** The prompt for a new session that finishes the extension install in the browser itself. */
export function extensionInstallPrompt(browser: 'chrome' | 'edge', folder: string): string {
  const name = browser === 'edge' ? 'Microsoft Edge' : 'Google Chrome'
  const page = browser === 'edge' ? 'edge://extensions' : 'chrome://extensions'
  const toggle = browser === 'edge' ? '左侧栏底部' : '右上角'
  const load = browser === 'edge' ? '「加载解压缩的扩展」（英文界面叫 Load unpacked）' : '「加载未打包的扩展程序」（英文界面叫 Load unpacked）'
  return [
    `请用电脑控制帮我在 ${name} 里装好「DeepSeek Harness 电脑控制」浏览器扩展。本机组件已经由插件装好，扩展文件夹是：`,
    folder,
    '',
    '步骤：',
    `1. 用 open_application 把 ${name} 调到前台（没开就启动它），按 ctrl+t 新建标签页，输入 ${page} 并回车。`,
    `2. 打开扩展程序页${toggle}的「开发者模式」开关（已打开就跳过）。页面上的控件用 ui_elements 就能找到，开关的 automationId 是 devMode，加载按钮是 loadUnpacked，用 ui_action 操作最快。`,
    `3. 点${load}，在弹出的选择文件夹对话框里把上面的完整路径填进「文件夹」框（ui_action set_value，目标 id:1152），然后直接点「选择文件夹」，不要按回车：回车会先进入这个文件夹，再点按钮就会提示路径不存在。如果已经进入了 browser-extension 文件夹，「文件夹」框清空后直接点「选择文件夹」即可。`,
    '4. 确认扩展列表里出现「DeepSeek Harness 电脑控制」；列表里已有同名扩展时，点它的「重新加载」即可，不要重复加载。',
    '5. 用 browser 工具以 lane: "user" 打开 https://example.com，能读到页面就说明扩展已连上（刚装好时可能要等几秒再试一次），然后关掉这个标签页，告诉我结果。',
    '',
    '只用电脑控制和 browser 工具操作，不要用命令行脚本模拟按键或改扩展文件。步骤走不通时停下来告诉我卡在哪；浏览器要求我确认或输入密码时，也交给我处理。',
  ].join('\n')
}

interface ClientContext {
  effect(execute: () => (() => void) | void, label?: string): void
  inject?(deps: string[], callback: (scope: { effect(fn: () => (() => void) | void, label?: string): void; inputTriggers?: unknown; uiWorkspace?: UiWorkspace }) => void): void
  slots: {
    inject(name: string, register: () => unknown): void
    register(meta: Record<string, unknown>, render: (props: unknown) => unknown): unknown
  }
  remote: {
    $on?(event: string, listener: (...args: unknown[]) => void): () => void
    settings: {
      describe(): Promise<RemoteResult<{ writable: boolean; namespaces: NamespaceView[] }>>
      mutate(ns: string, ops: { op: 'set' | 'unset'; path: string[]; value?: unknown }[], expectedRevision?: number): Promise<RemoteResult<unknown>>
    }
  }
}

interface Status {
  version?: string
  helper: 'ready' | 'error'
  error?: string
  platform: string
  controlling: boolean
  displays: Array<{ width: number; height: number; dpi: number; primary: boolean; shot: ScreenshotSizeInfo; compactShot?: ScreenshotSizeInfo }>
}

/** Form state: numbers and lists as text so half-typed values do not jump. */
interface Draft {
  accessMode: Settings['accessMode']
  sessionMode: Settings['sessionMode']
  blockedApps: string
  overlay: boolean
  overlayLabel: string
  hostWindow: Settings['hostWindow']
  petSize: Settings['petSize']
  cardOpacity: number
  typingMode: Settings['typingMode']
  quickSteps: boolean
  pauseOnUserInput: boolean
  reportUserActions: boolean
  userIdleMs: string
  autoScreenshot: boolean
  autoScreenshotDetail: Settings['autoScreenshotDetail']
  settleMs: string
  maxLongEdge: string
  maxMegapixels: string
  jpegQuality: string
  keepScreenshots: string
  uiaPointClick: boolean
  restorePointer: boolean
  protectPasswords: boolean
  windowChangeGuard: boolean
  handOff: boolean
  workMode: WorkMode
  browserLane: Settings['browserLane']
  agentBrowser: Settings['agentBrowser']
  cdpEnabled: boolean
  cdpPort: string
}

const h = React.createElement

function draftFrom(value: unknown): Draft {
  const s = resolveConfig(value)
  return {
    accessMode: s.accessMode,
    sessionMode: s.sessionMode,
    blockedApps: s.blockedApps.join('\n'),
    overlay: s.overlay,
    overlayLabel: s.overlayLabel,
    hostWindow: s.hostWindow,
    petSize: s.petSize,
    cardOpacity: s.cardOpacity,
    typingMode: s.typingMode,
    quickSteps: s.quickSteps,
    pauseOnUserInput: s.pauseOnUserInput,
    reportUserActions: s.reportUserActions,
    userIdleMs: String(s.userIdleMs),
    autoScreenshot: s.autoScreenshot,
    autoScreenshotDetail: s.autoScreenshotDetail,
    settleMs: String(s.settleMs),
    maxLongEdge: String(s.maxLongEdge),
    maxMegapixels: String(Math.round(s.maxPixels / 10_000) / 100),
    jpegQuality: String(s.jpegQuality),
    keepScreenshots: String(s.keepScreenshots),
    uiaPointClick: s.uiaPointClick,
    restorePointer: s.restorePointer,
    protectPasswords: s.protectPasswords,
    windowChangeGuard: s.windowChangeGuard,
    handOff: s.handOff !== false,
    workMode: s.workMode,
    browserLane: s.browserLane,
    agentBrowser: s.agentBrowser,
    cdpEnabled: s.cdpEnabled,
    cdpPort: String(s.cdpPort),
  }
}

/** Range-checked numbers; returns field errors keyed by Draft field. */
function validate(d: Draft): Partial<Record<keyof Draft, string>> {
  const errors: Partial<Record<keyof Draft, string>> = {}
  const check = (key: keyof Draft, min: number, max: number) => {
    const n = Number(d[key])
    if (String(d[key]).trim() === '' || !Number.isFinite(n) || n < min || n > max) errors[key] = `${min} – ${max}`
  }
  check('userIdleMs', 300, 10_000)
  check('settleMs', 0, 5000)
  check('maxLongEdge', 640, 3840)
  check('maxMegapixels', 0.3, 8)
  check('jpegQuality', 30, 100)
  check('keepScreenshots', 0, 20)
  check('cdpPort', 0, 65535)
  return errors
}

function valuesFrom(d: Draft): Record<string, unknown> {
  return {
    accessMode: d.accessMode,
    sessionMode: d.sessionMode,
    defaultSessionEnabled: d.sessionMode !== 'off',
    blockedApps: d.blockedApps.split(/[\n,，]/).map(item => item.trim()).filter(Boolean),
    overlay: d.overlay,
    overlayLabel: d.overlayLabel.trim() || DEFAULTS.overlayLabel,
    hostWindow: d.hostWindow,
    petStyle: d.petSize === 'standard' ? 'card' : d.petSize,
    cardOpacity: d.cardOpacity,
    typingMode: d.typingMode,
    quickSteps: d.quickSteps,
    pauseOnUserInput: d.pauseOnUserInput,
    reportUserActions: d.reportUserActions,
    userIdleMs: Math.round(Number(d.userIdleMs)),
    autoScreenshot: d.autoScreenshot,
    autoScreenshotDetail: d.autoScreenshotDetail,
    settleMs: Math.round(Number(d.settleMs)),
    maxLongEdge: Math.round(Number(d.maxLongEdge)),
    maxPixels: Math.round(Number(d.maxMegapixels) * 1_000_000),
    jpegQuality: Math.round(Number(d.jpegQuality)),
    keepScreenshots: Math.round(Number(d.keepScreenshots)),
    uiaPointClick: d.uiaPointClick,
    restorePointer: d.restorePointer,
    protectPasswords: d.protectPasswords,
    windowChangeGuard: d.windowChangeGuard,
    handOff: d.handOff,
    workMode: d.workMode,
    browserLane: d.browserLane,
    agentBrowser: d.agentBrowser,
    cdpEnabled: d.cdpEnabled,
    cdpPort: Math.round(Number(d.cdpPort)),
  }
}

const settingsCss = `
@keyframes dshcu-fade-in{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:translateY(0)}}
.dshcu-card{display:grid;gap:14px;padding:18px 20px;border-radius:var(--dsw-radius-lg,14px);border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.025));transition:border-color .18s ease,box-shadow .18s ease}
.dshcu-card:hover{border-color:var(--dsw-alias-border-l3,rgba(127,127,127,.3))}
.dshcu-row{display:flex;gap:16px;align-items:center;justify-content:space-between;padding:8px 10px;margin:0 -10px;border-radius:10px;transition:background-color .14s ease}
.dshcu-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.055))}
.dshcu-divider{height:1px;background:var(--dsw-alias-border-l2,rgba(127,127,127,.14));margin:2px 0}
.dshcu-switch{position:relative;flex:0 0 auto;width:42px;height:24px;border-radius:999px;border:none;padding:2px;cursor:pointer;background:var(--dsw-alias-border-l3,rgba(127,127,127,.35));transition:background-color .2s cubic-bezier(.22,1,.36,1),box-shadow .18s ease,opacity .15s}
.dshcu-switch[aria-checked=true]{background:${ACCENT}}
.dshcu-switch:hover:not(:disabled){box-shadow:0 0 0 3px color-mix(in srgb,${ACCENT} 16%,transparent)}
.dshcu-switch:focus-visible{outline:none;box-shadow:0 0 0 3px color-mix(in srgb,${ACCENT} 34%,transparent)}
.dshcu-switch:disabled{opacity:.45;cursor:default}
.dshcu-switch-thumb{display:block;width:20px;height:20px;border-radius:999px;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.22);transform:translateX(0);transition:transform .24s cubic-bezier(.34,1.56,.64,1),width .14s ease,margin-left .14s ease}
.dshcu-switch[aria-checked=true] .dshcu-switch-thumb{background:${ACCENT_INK};transform:translateX(18px)}
.dshcu-switch:active:not(:disabled) .dshcu-switch-thumb{width:24px}
.dshcu-switch[aria-checked=true]:active:not(:disabled) .dshcu-switch-thumb{margin-left:-4px}
.dshcu-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:7px 14px;font-size:13px;font-weight:500;border-radius:var(--dsw-radius-md,9px);border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));background:var(--dsw-alias-bg-layer-3,transparent);color:inherit;cursor:pointer;transition:background-color .15s ease,border-color .15s ease,transform .12s cubic-bezier(.22,1,.36,1),box-shadow .15s ease,opacity .15s}
.dshcu-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.09));border-color:color-mix(in srgb,${ACCENT} 45%,var(--dsw-alias-border-l3,rgba(127,127,127,.4)));transform:translateY(-0.5px)}
.dshcu-btn:active:not(:disabled){transform:translateY(0) scale(.975)}
.dshcu-btn:focus-visible{outline:none;box-shadow:0 0 0 3px color-mix(in srgb,${ACCENT} 25%,transparent)}
.dshcu-btn:disabled{opacity:.48;cursor:default}
.dshcu-btn-primary{border-color:${ACCENT};background:${ACCENT};color:${ACCENT_INK}}
.dshcu-btn-primary:hover:not(:disabled){background:color-mix(in srgb,${ACCENT} 88%,#fff);border-color:${ACCENT};box-shadow:0 3px 10px color-mix(in srgb,${ACCENT} 28%,transparent)}
.dshcu-input{box-sizing:border-box;width:100%;padding:8px 11px;font-size:13px;border-radius:var(--dsw-radius-md,9px);border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));background:var(--dsw-alias-bg-layer-3,transparent);color:inherit;transition:border-color .16s ease,box-shadow .16s ease,background-color .16s ease}
.dshcu-input:hover:not(:disabled){border-color:var(--dsw-alias-border-l3,rgba(127,127,127,.45))}
.dshcu-input:focus{outline:none;border-color:${ACCENT};box-shadow:0 0 0 3px color-mix(in srgb,${ACCENT} 18%,transparent)}
.dshcu-badge{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;font-size:12px;font-weight:500;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.06));color:var(--dsw-alias-label-secondary,#666)}
.dshcu-metric-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 12px;border-radius:10px;background:color-mix(in srgb,${ACCENT} 6%,transparent);border:1px solid color-mix(in srgb,${ACCENT} 18%,transparent);font-size:12px;line-height:1.5}
.dshcu-toast{animation:dshcu-fade-in .18s ease}
.dshcu-modes{position:relative;display:grid;grid-template-columns:repeat(4,1fr);padding:4px;border-radius:13px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.07));border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18))}
.dshcu-modes:focus-within{box-shadow:0 0 0 3px color-mix(in srgb,${ACCENT} 18%,transparent)}
.dshcu-mode-thumb{position:absolute;top:4px;bottom:4px;left:4px;width:calc((100% - 8px) / 4);border-radius:10px;background:${ACCENT};box-shadow:0 2px 8px color-mix(in srgb,${ACCENT} 30%,transparent);transition:transform .3s cubic-bezier(.22,1,.36,1)}
.dshcu-mode{position:relative;z-index:1;display:grid;gap:2px;justify-items:center;padding:9px 4px;border:none;border-radius:10px;background:transparent;color:inherit;font:inherit;cursor:pointer;transition:color .2s ease}
.dshcu-mode:focus-visible{outline:none}
.dshcu-mode:disabled{cursor:default;opacity:.55}
.dshcu-mode-name{font-size:13.5px;font-weight:600}
.dshcu-mode-sub{font-size:11px;opacity:.7}
.dshcu-mode[aria-checked=true]{color:${ACCENT_INK}}
.dshcu-mode-scale{display:flex;justify-content:space-between;font-size:11px;color:var(--dsw-alias-label-tertiary,#888);padding:0 6px}
`

const WORK_MODES: ReadonlyArray<{ id: WorkMode; name: string; sub: string; hint: string }> = [
  { id: 'collab', name: '协作', sub: '看得见 · 能插手', hint: '每一步都在你眼前做。遇到多个候选、关键或不可撤销的步骤，会圈出来等你点选或确认。' },
  { id: 'efficient', name: '效率', sub: '最快 · 默认', hint: '自动挑最快的路线：能在后台点的控件直接后台点，需要时直接用鼠标键盘。你动鼠标或打字时 AI 会暂停让你。' },
  { id: 'quiet', name: '静默', sub: '少打扰', hint: '你照常用电脑。AI 在自己的工作窗口里后台点击、输入、滚动，窗口被挡住也没关系；实在没有后台办法的步骤，才等你停手的间隙借用前台一瞬间，用完立刻把窗口和鼠标还给你。' },
  { id: 'background', name: '后台', sub: '不抢焦点', hint: '绝不抢你的前台窗口、鼠标和键盘。只能前台完成的步骤会在 DeepSeek Harness 里弹出请求，你同意后本轮临时切到协作模式。' },
]

/** The work mode slider: four stops from most visible to least intrusive. */
interface ExtensionState {
  ok: boolean
  error?: string
  installed: boolean
  connected: boolean
  product?: string
  extensionDir: string
  browsers?: { chrome: boolean; edge: boolean }
}

/** Background web pages: which browser, and the one-click extension install. */
function BrowserCard({ draft, disabled, edit }: {
  draft: Draft
  disabled: boolean
  edit<K extends keyof Draft>(key: K, value: Draft[K]): void
}) {
  const [ext, setExt] = React.useState<ExtensionState | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [note, setNote] = React.useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const refresh = React.useCallback(async () => {
    try {
      const response = await fetch(EXTENSION_ROUTE, { credentials: 'same-origin', cache: 'no-store' })
      setExt(await response.json() as ExtensionState)
    } catch { setExt(null) }
  }, [])
  React.useEffect(() => {
    void refresh()
    const timer = setInterval(() => { void refresh() }, 5000)
    return () => clearInterval(timer)
  }, [refresh])
  const run = async (op: 'install' | 'open' | 'uninstall', browser?: 'chrome' | 'edge') => {
    setBusy(true)
    setNote(null)
    // With DSH's workspace navigation, a new session does the browser-side steps; otherwise the user does them.
    const workspace = op === 'install' ? uiWorkspace : undefined
    try {
      const response = await fetch(EXTENSION_ROUTE, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op, browser, open: workspace === undefined }) })
      const result = await response.json() as ExtensionState
      setExt(result)
      if (!result.ok) setNote({ kind: 'error', text: result.error ?? '操作失败' })
      else if (workspace) {
        workspace.startSession(undefined, { prompt: extensionInstallPrompt(browser ?? 'chrome', result.extensionDir), whenDraftExists: 'replace' })
        setNote({ kind: 'ok', text: '本机组件已装好，并在新会话里填好了安装提示词：按回车发送，AI 会替你在浏览器里完成剩下的步骤。' })
      }
      else if (op === 'install') setNote({ kind: 'ok', text: '已就绪：在打开的扩展程序页开启「开发者模式」，点「加载未打包的扩展程序」（Edge 叫「加载解压缩的扩展」），选中刚打开的文件夹。' })
      else if (op === 'uninstall') setNote({ kind: 'ok', text: '已移除本机组件；再在浏览器扩展程序页删除扩展即可。' })
    } catch (error) {
      setNote({ kind: 'error', text: (error as Error).message })
    } finally {
      setBusy(false)
    }
  }
  const copyPath = async () => {
    if (!ext) return
    try { await navigator.clipboard.writeText(ext.extensionDir); setNote({ kind: 'ok', text: '已复制扩展文件夹路径' }) } catch { setNote({ kind: 'error', text: ext.extensionDir }) }
  }
  const off = draft.browserLane === 'off'
  const status = ext === null ? '无法获取扩展状态'
    : ext.connected ? `扩展已连接：${ext.product ?? '浏览器'}`
      : ext.installed ? '扩展组件已安装，等待浏览器里的扩展连接（浏览器需开着）'
        : '未安装浏览器扩展'
  const which = (ext?.browsers?.edge && !ext.browsers.chrome) ? 'edge' : draft.agentBrowser === 'edge' ? 'edge' : 'chrome'
  return h('section', { className: 'dshcu-card' },
    h('div', { style: S.cardHeader }, h('h3', { style: S.cardTitle }, '浏览器')),
    h('p', { style: S.hint }, '网页任务走后台标签页：通过开发者协议直接操作页面，不动你的鼠标、键盘和前台窗口。可以用 AI 自己的浏览器（独立资料、屏幕外运行），也可以装扩展后用你自己的浏览器（带你的登录状态，AI 只碰它自己开的标签页和你共享的标签页）。'),
    h('div', { style: S.grid2 },
      h('div', { style: S.label }, '后台网页通道',
        h(Select, {
          label: '后台网页通道', disabled, value: draft.browserLane,
          options: [
            { value: 'auto', label: '自动（扩展已连接就用你的浏览器）' },
            { value: 'agent', label: 'AI 自己的浏览器' },
            { value: 'extension', label: '你的浏览器（需扩展）' },
            { value: 'off', label: '关闭' },
          ],
          onChange: (value: string) => edit('browserLane', value as Draft['browserLane']),
        })),
      h('div', { style: S.label }, 'AI 自己的浏览器',
        h(Select, {
          label: 'AI 自己的浏览器', disabled: disabled || off, value: draft.agentBrowser,
          options: [
            { value: 'auto', label: '自动（Chrome 优先，没有就用 Edge）' },
            { value: 'chrome', label: 'Google Chrome' },
            { value: 'edge', label: 'Microsoft Edge' },
          ],
          onChange: (value: string) => edit('agentBrowser', value as Draft['agentBrowser']),
        })),
    ),
    off ? null : h('div', { style: S.statusLine },
      h('span', { style: { ...S.dot, background: ext?.connected ? '#22c55e' : ext?.installed ? '#f59e0b' : '#999' } }),
      status,
    ),
    off ? null : h('div', { style: S.actions },
      h('button', { type: 'button', className: 'dshcu-btn dshcu-btn-primary', disabled: busy, onClick: () => { void run('install', which) } }, busy ? '处理中…' : ext?.installed ? '重新安装浏览器扩展' : '一键安装浏览器扩展'),
      ext?.installed ? h('button', { type: 'button', className: 'dshcu-btn', disabled: busy, onClick: () => { void run('open', which) } }, '打开扩展程序页') : null,
      ext?.installed ? h('button', { type: 'button', className: 'dshcu-btn', onClick: () => { void copyPath() } }, '复制扩展文件夹路径') : null,
      ext?.installed ? h('button', { type: 'button', className: 'dshcu-btn', disabled: busy, onClick: () => { void run('uninstall') } }, '移除') : null,
    ),
    note ? h('p', { className: 'dshcu-toast', style: note.kind === 'error' ? S.error : S.ok }, note.text) : null,
    off || ext?.connected ? null : h('p', { style: S.hint }, uiWorkspace
      ? '点「一键安装」：插件写好本机组件，再开一个新会话并填好安装提示词，你按回车发送，AI 就会在浏览器里打开开发者模式、加载扩展并验证连接。也可以点「打开扩展程序页」自己装：打开「开发者模式」，点「加载未打包的扩展程序」（Edge 叫「加载解压缩的扩展」），选中扩展文件夹。Chrome 和 Edge 都支持。'
      : '安装步骤：① 点「一键安装」，插件写好本机组件并打开浏览器的扩展程序页和扩展文件夹；② 打开右上角「开发者模式」；③ 点「加载未打包的扩展程序」（Edge 叫「加载解压缩的扩展」），选中打开的文件夹。Chrome 和 Edge 都支持。'),
  )
}

function WorkModeSlider({ value, disabled, onChange }: { value: WorkMode; disabled: boolean; onChange(value: WorkMode): void }) {
  const index = Math.max(0, WORK_MODES.findIndex(mode => mode.id === value))
  const current = WORK_MODES[index]!
  const step = (delta: number) => {
    const next = WORK_MODES[Math.min(WORK_MODES.length - 1, Math.max(0, index + delta))]!
    if (next.id !== value) onChange(next.id)
  }
  return h('div', { style: { display: 'grid', gap: 8 } },
    h('div', {
      className: 'dshcu-modes', role: 'radiogroup', 'aria-label': '工作模式',
      onKeyDown: (e: React.KeyboardEvent) => {
        if (disabled) return
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); step(1) }
        if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); step(-1) }
      },
    },
      h('span', { className: 'dshcu-mode-thumb', style: { transform: `translateX(${index * 100}%)` } }),
      ...WORK_MODES.map(mode => h('button', {
        key: mode.id, type: 'button', role: 'radio', className: 'dshcu-mode', disabled,
        'aria-checked': mode.id === current.id, tabIndex: mode.id === current.id ? 0 : -1,
        onClick: () => { if (mode.id !== value) onChange(mode.id) },
      },
        h('span', { className: 'dshcu-mode-name' }, mode.name),
        h('span', { className: 'dshcu-mode-sub' }, mode.sub),
      )),
    ),
    h('div', { className: 'dshcu-mode-scale' }, h('span', null, '← 更直观'), h('span', null, '更少打扰 →')),
    h('p', { key: current.id, className: 'dshcu-toast', style: { ...S.hint, fontSize: 12.5 } }, current.hint),
  )
}

const S: Record<string, React.CSSProperties> = {
  page: { display: 'grid', gap: 18, maxWidth: 880, paddingBottom: 40, color: 'var(--dsw-alias-label-primary, inherit)' },
  title: { margin: 0, fontSize: 21, fontWeight: 650, letterSpacing: '-0.01em' },
  subtitle: { margin: '6px 0 0', fontSize: 13, lineHeight: 1.65, color: 'var(--dsw-alias-label-secondary, #666)' },
  card: { display: 'grid', gap: 14, padding: '18px 20px', borderRadius: 'var(--dsw-radius-lg, 14px)', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.2))' },
  cardHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  cardTitle: { margin: 0, fontSize: 15, fontWeight: 600, letterSpacing: '-0.01em' },
  hint: { margin: 0, fontSize: 12, lineHeight: 1.55, color: 'var(--dsw-alias-label-tertiary, #888)' },
  label: { display: 'grid', gap: 6, fontSize: 13, fontWeight: 500, alignContent: 'start' },
  grid2: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 14 },
  input: { boxSizing: 'border-box', width: '100%', padding: '8px 11px', fontSize: 13, borderRadius: 'var(--dsw-radius-md, 9px)', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28))', background: 'transparent', color: 'inherit' },
  toggleRow: { display: 'flex', gap: 16, alignItems: 'center', justifyContent: 'space-between' },
  toggleText: { display: 'grid', gap: 3, fontSize: 13, fontWeight: 500 },
  error: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary, #d33)' },
  ok: { fontSize: 12, color: 'var(--dsw-alias-state-success-primary, #2a2)' },
  actions: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
  primary: { padding: '7px 16px', fontSize: 13, borderRadius: 'var(--dsw-radius-md, 9px)', border: `1px solid ${ACCENT}`, background: ACCENT, color: ACCENT_INK, cursor: 'pointer' },
  secondary: { padding: '7px 14px', fontSize: 13, borderRadius: 'var(--dsw-radius-md, 9px)', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28))', background: 'transparent', color: 'inherit', cursor: 'pointer' },
  statusLine: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 13, fontWeight: 500 },
  dot: { width: 8, height: 8, borderRadius: 4, flex: '0 0 auto' },
}

function Switch({ checked, disabled, label, onChange }: { checked: boolean; disabled: boolean; label: string; onChange(value: boolean): void }) {
  return h('button', {
    type: 'button', role: 'switch', className: 'dshcu-switch', 'aria-checked': checked, 'aria-label': label, disabled,
    onClick: () => onChange(!checked),
  }, h('span', { className: 'dshcu-switch-thumb' }))
}

function ToggleRow({ title, hint, checked, disabled, onChange }: { title: string; hint: string; checked: boolean; disabled: boolean; onChange(value: boolean): void }) {
  return h('div', { className: 'dshcu-row' },
    h('div', { style: S.toggleText }, title, h('span', { style: { ...S.hint, fontWeight: 400 } }, hint)),
    h(Switch, { checked, disabled, label: title, onChange }),
  )
}

function NumberField({ label, unit, value, error, disabled, onChange }: { label: string; unit: string; value: string; error: string | undefined; disabled: boolean; onChange(value: string): void }) {
  return h('label', { style: S.label },
    label,
    h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
      h('input', { className: 'dshcu-input', inputMode: 'decimal', value, disabled, onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange(e.target.value) }),
      h('span', { style: { ...S.hint, whiteSpace: 'nowrap' } }, unit),
    ),
    error === undefined ? null : h('span', { style: S.error }, `范围 ${error}`),
  )
}

function ComputerUseSection({ ctx }: { ctx: ClientContext }) {
  const [loaded, setLoaded] = React.useState(false)
  const [writable, setWritable] = React.useState(false)
  const [view, setView] = React.useState<NamespaceView | undefined>(undefined)
  const [draft, setDraft] = React.useState<Draft>(() => draftFrom(undefined))
  const [dirty, setDirty] = React.useState(false)
  const dirtyRef = React.useRef(false)
  dirtyRef.current = dirty
  const draftRef = React.useRef(draft)
  draftRef.current = draft
  const [saving, setSaving] = React.useState(false)
  /** The draft whose save failed: not retried until it is edited again. */
  const [failed, setFailed] = React.useState<Draft | null>(null)
  const [message, setMessage] = React.useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [status, setStatus] = React.useState<Status | null>(null)
  const [cache, setCache] = React.useState<CacheStats | null>(null)
  const [cacheBusy, setCacheBusy] = React.useState(false)
  const [cacheNote, setCacheNote] = React.useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [updateBusy, setUpdateBusy] = React.useState(false)
  const [updateInfo, setUpdateInfo] = React.useState<UpdateCheckState | null>(null)

  const load = React.useCallback(async (reset: boolean) => {
    try {
      const result = await ctx.remote.settings.describe()
      if (!result.ok) throw new Error(result.error.message)
      const found = result.value.namespaces.find(item => item.ns === ENTRY_ID)
      setWritable(result.value.writable)
      setView(found)
      if (reset || !dirtyRef.current) {
        // Keep the text as typed when it already means the stored values (a trailing newline in a list, say).
        const stored = draftFrom(found?.value)
        if (reset || JSON.stringify(valuesFrom(stored)) !== JSON.stringify(valuesFrom(draftRef.current))) setDraft(stored)
        setDirty(false)
      }
    } catch (error) {
      setMessage({ kind: 'error', text: `读取设置失败：${(error as Error).message}` })
    } finally {
      setLoaded(true)
    }
  }, [ctx])

  const refreshStatus = React.useCallback(async () => {
    try {
      const response = await fetch(STATUS_ROUTE, { credentials: 'same-origin' })
      setStatus(await response.json() as Status)
    } catch {
      setStatus(null)
    }
  }, [])

  const refreshCache = React.useCallback(async () => {
    setCacheBusy(true)
    try {
      const response = await fetch(SCREENSHOTS_ROUTE, { credentials: 'same-origin' })
      setCache(await response.json() as CacheStats)
    } catch {
      setCache(null)
    } finally {
      setCacheBusy(false)
    }
  }, [])

  const cleanCache = async () => {
    setCacheBusy(true)
    setCacheNote(null)
    try {
      const response = await fetch(SCREENSHOTS_CLEAN_ROUTE, { method: 'POST', credentials: 'same-origin' })
      const result = await response.json() as CacheStats & { bytes: number }
      if (!result.ok) throw new Error(result.error ?? '清理失败')
      setCacheNote({ kind: 'ok', text: result.removed ? `已清理 ${result.removed} 张截图` : '没有可清理的截图' })
      await refreshCache()
    } catch (error) {
      setCacheNote({ kind: 'error', text: `清理失败：${(error as Error).message}` })
    } finally {
      setCacheBusy(false)
    }
  }

  React.useEffect(() => {
    void load(true)
    void refreshStatus()
    void refreshCache()
    return ctx.remote.$on?.('settings/document-updated', (ns: unknown) => { if (ns === ENTRY_ID) { void load(false); void refreshStatus() } }) ?? undefined
  }, [ctx, load, refreshStatus])

  const edit = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft(previous => ({ ...previous, [key]: value }))
    setDirty(true)
    setMessage(null)
  }

  const errors = validate(draft)
  const invalid = Object.keys(errors).length > 0
  const disabled = !writable || view === undefined

  const save = async () => {
    if (view === undefined || invalid) return
    setSaving(true)
    const saved = draft
    try {
      const values = valuesFrom(saved)
      const result = await ctx.remote.settings.mutate(ENTRY_ID, Object.entries(values).map(([key, value]) => ({ op: 'set' as const, path: [key], value })), view.revision)
      if (!result.ok) throw new Error(result.error.message)
      setMessage({ kind: 'ok', text: '已自动保存，下一步操作即生效' })
      // Edits made while the request was in flight stay dirty and go out in the next save.
      if (draftRef.current === saved) { dirtyRef.current = false; setDirty(false) }
      await load(false)
      void refreshStatus()
    } catch (error) {
      setFailed(saved)
      setMessage({ kind: 'error', text: `保存失败：${(error as Error).message}` })
    } finally {
      setSaving(false)
    }
  }

  // Every change saves itself: a switch that silently needs a Save button at the bottom of a long page gets lost.
  React.useEffect(() => {
    if (!dirty || invalid || disabled || saving || failed === draft) return
    const timer = setTimeout(() => { void save() }, 500)
    return () => clearTimeout(timer)
  }, [draft, dirty, invalid, disabled, saving, failed])

  const preview = async () => {
    try {
      const response = await fetch(PREVIEW_ROUTE, { method: 'POST', credentials: 'same-origin' })
      if (response.status === 409) setMessage({ kind: 'error', text: 'AI 正在操控电脑，暂时不能预览' })
      else if (!response.ok) setMessage({ kind: 'error', text: '预览失败' })
    } catch {
      setMessage({ kind: 'error', text: '预览失败' })
    }
  }

  const exportDiagnostics = async () => {
    try {
      const response = await fetch(DIAGNOSTICS_ROUTE, { credentials: 'same-origin', cache: 'no-store' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const text = await response.text()
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `dsh-computer-use-diagnostics-${new Date().toISOString().slice(0, 10)}.txt`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
      setMessage({ kind: 'ok', text: '已导出脱敏诊断报告（不含输入文本、剪贴板和截图）' })
    } catch (error) {
      setMessage({ kind: 'error', text: `导出诊断失败：${(error as Error).message}` })
    }
  }

  const checkUpdate = async () => {
    setUpdateBusy(true)
    try {
      const response = await fetch(UPDATE_ROUTE, { credentials: 'same-origin', cache: 'no-store' })
      setUpdateInfo(await response.json() as UpdateCheckState)
    } catch (error) {
      setUpdateInfo({ current: status?.version ?? '0.0.0', hasUpdate: false, error: (error as Error).message })
    } finally {
      setUpdateBusy(false)
    }
  }

  if (!loaded) return h('div', { style: S.page }, '加载中…')

  const primary = status?.displays.find(d => d.primary) ?? status?.displays[0]
  const helperOk = status?.helper === 'ready'
  const limitLabel = (by: ScreenshotSizeInfo['limitedBy']): string =>
    by === 'pixels' ? '受限于总像素上限' : by === 'longEdge' ? '受限于最长边' : '未缩放'
  const draftMaxEdge = Number(draft.maxLongEdge)
  const draftMaxPixels = Number(draft.maxMegapixels) * 1_000_000
  const draftQuality = Number(draft.jpegQuality)
  const liveShot = primary && Number.isFinite(draftMaxEdge) && draftMaxEdge >= 640 && Number.isFinite(draftMaxPixels) && draftMaxPixels >= 300_000
    ? describeScreenshotSize(primary, { maxLongEdge: Math.round(draftMaxEdge), maxPixels: Math.round(draftMaxPixels) })
    : primary?.shot
  const liveCompactShot = primary && Number.isFinite(draftMaxEdge) && draftMaxEdge >= 640 && Number.isFinite(draftMaxPixels) && draftMaxPixels >= 300_000
    ? describeScreenshotSize(primary, compactLimits({
      maxLongEdge: Math.round(draftMaxEdge),
      maxPixels: Math.round(draftMaxPixels),
      jpegQuality: Number.isFinite(draftQuality) ? Math.round(draftQuality) : DEFAULTS.jpegQuality,
    }))
    : primary?.compactShot

  return h('div', { style: S.page },
    h('style', null, selectCss + settingsCss),
    h('div', null,
      h('h2', { style: S.title }, '电脑控制'),
      h('p', { style: S.subtitle }, '让 AI 看屏幕、点鼠标、敲键盘操控这台 Windows 电脑。操控时屏幕四周泛起橙色光晕；按 Esc 暂停 / 继续，随时点击鼠标或打字接管。'),
    ),
    view === undefined ? h('div', { style: S.error }, '没有找到本插件的设置项（插件可能未启用）。') : null,
    view !== undefined && !writable ? h('div', { style: S.error }, '当前设置为只读。') : null,

    // Work mode
    h('section', { className: 'dshcu-card' },
      h('div', { style: S.cardHeader }, h('h3', { style: S.cardTitle }, '工作模式')),
      h(WorkModeSlider, { value: draft.workMode, disabled, onChange: value => edit('workMode', value) }),
    ),

    // Status
    h('section', { className: 'dshcu-card' },
      h('div', { style: S.cardHeader },
        h('div', { style: S.statusLine },
          h('span', { style: { ...S.dot, background: status === null ? '#999' : helperOk ? '#22c55e' : '#ef4444', boxShadow: helperOk ? '0 0 0 3px rgba(34,197,94,.2)' : undefined } }),
          status === null ? '无法获取状态' : helperOk ? (status.controlling ? '正在操控电脑' : '控制引擎就绪') : `控制组件不可用：${status.error ?? ''}`,
          status?.version ? h('span', { className: 'dshcu-badge' }, `v${status.version}`) : null,
          primary ? h('span', { className: 'dshcu-badge' }, `${primary.width}×${primary.height} · ${Math.round(primary.dpi / 96 * 100)}%`) : null,
          status && status.displays.length > 1 ? h('span', { className: 'dshcu-badge' }, `${status.displays.length} 块显示器`) : null,
        ),
      ),
      updateInfo
        ? h('p', { className: 'dshcu-toast', style: updateInfo.error ? S.error : updateInfo.hasUpdate ? S.ok : S.hint },
          updateInfo.error
            ? `检查更新失败：${updateInfo.error}`
            : updateInfo.hasUpdate
              ? `发现新版本 v${updateInfo.latest}（当前 v${updateInfo.current}，来源 ${updateInfo.source}），可在「插件」页更新。`
              : `已是最新版本 v${updateInfo.current}（${updateInfo.source ?? 'npm'}）。`)
        : null,
      h('div', { style: S.actions },
        h('button', { type: 'button', className: 'dshcu-btn dshcu-btn-primary', onClick: () => { void preview() } }, '预览浮层效果'),
        h('button', { type: 'button', className: 'dshcu-btn', onClick: () => { void refreshStatus() } }, '刷新状态'),
        h('button', { type: 'button', className: 'dshcu-btn', disabled: updateBusy, onClick: () => { void checkUpdate() } }, updateBusy ? '检查中…' : '检查更新'),
        h('button', { type: 'button', className: 'dshcu-btn', onClick: () => { void exportDiagnostics() } }, '导出诊断报告'),
      ),
      h('p', { style: S.hint }, '预览 4 秒：按已保存的设置显示光晕、进度卡片尺寸与按钮悬停效果；诊断报告已脱敏，不含输入文本与截图。'),
    ),

    h(BrowserCard, { draft, disabled, edit }),

    // Access & Safety
    h('section', { className: 'dshcu-card' },
      h('div', { style: S.cardHeader }, h('h3', { style: S.cardTitle }, '会话与安全护栏')),
      h('div', { style: S.grid2 },
        h('div', { style: S.label },
          '会话启用方式',
          h(Select, {
            label: '会话启用方式', disabled, value: draft.sessionMode,
            options: [
              { value: 'off', label: '按会话开启（默认关闭，推荐）' },
              { value: 'on', label: '新会话默认开启（保留输入框开关）' },
              { value: 'always', label: '总是开启（隐藏输入框开关）' },
            ],
            onChange: (value: string) => edit('sessionMode', value as Settings['sessionMode']),
          }),
          h('span', { style: { ...S.hint, fontWeight: 400 } },
            draft.sessionMode === 'always'
              ? '所有会话始终开启，隐藏输入框左下角「电脑控制」胶囊按钮。'
              : draft.sessionMode === 'on'
                ? '新会话默认开启，保留输入框胶囊并支持 /cu 随时关闭。'
                : '普通对话不加载桌面工具；通过输入框胶囊或 /cu on 按需开启。',
          ),
        ),
        h('div', { style: S.label },
          '授权方式',
          h(Select, {
            label: '授权方式', disabled, value: draft.accessMode,
            options: [{ value: 'per-app', label: '按应用授权（每会话批准）' }, { value: 'allow-all', label: '全部允许（不弹审批）' }],
            onChange: (value: string) => edit('accessMode', value as Settings['accessMode']),
          }),
          h('span', { style: { ...S.hint, fontWeight: 400 } }, '完全权限或自动审查模式自动批准；DSH 自身窗口永远受保护。'),
        ),
      ),
      h('div', { className: 'dshcu-divider' }),
      h(ToggleRow, {
        title: '密码框硬保护',
        hint: '检测 UIA IsPassword 与 Win32 ES_PASSWORD 结构位：脱敏内容为 [password]，拒绝自动输入密码。',
        checked: draft.protectPasswords,
        disabled,
        onChange: value => edit('protectPasswords', value),
      }),
      h(ToggleRow, {
        title: '窗口位移 / 遮挡防误点',
        hint: '坐标点击前核对前台窗口自上次截图后是否移动/缩放或被新弹窗遮挡，发生变化时阻止盲点。',
        checked: draft.windowChangeGuard,
        disabled,
        onChange: value => edit('windowChangeGuard', value),
      }),
      h(ToggleRow, {
        title: '需要你动手时暂停等待',
        hint: 'AI 圈出密码框、列出候选项时暂停，等你在这台电脑上操作后点 ▶ 继续。用远程控制、无法亲自点击时请关闭：AI 只圈出位置，改在对话里问你。',
        checked: draft.handOff,
        disabled,
        onChange: value => edit('handOff', value),
      }),
      h('div', { className: 'dshcu-divider' }),
      h('label', { style: S.label },
        '禁止操控的应用',
        h('textarea', {
          className: 'dshcu-input',
          style: { minHeight: 68, resize: 'vertical' }, value: draft.blockedApps, disabled, spellCheck: false,
          placeholder: '每行一个，名称或 exe，例如：\nalipay\n网银助手',
          onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => edit('blockedApps', e.target.value),
        }),
        h('span', { style: { ...S.hint, fontWeight: 400 } }, '1Password、Bitwarden、KeePass 等密码管理器始终内置禁止；命令解释器无法通过 open_application 启动。'),
      ),
    ),

    // Look & Pet Card
    h('section', { className: 'dshcu-card' },
      h('div', { style: S.cardHeader }, h('h3', { style: S.cardTitle }, '操控外观与进度卡片')),
      h(ToggleRow, { title: '橙色光晕与协作光标', hint: '屏幕边缘光晕与 Codex 风格滑行光标；点击落点后短暂可进截图供模型核对。', checked: draft.overlay, disabled, onChange: value => edit('overlay', value) }),
      h('div', { style: S.grid2 },
        h('label', { style: S.label },
          '提示条名称',
          h('input', { className: 'dshcu-input', value: draft.overlayLabel, disabled, maxLength: 40, onChange: (e: React.ChangeEvent<HTMLInputElement>) => edit('overlayLabel', e.target.value) }),
          h('span', { style: { ...S.hint, fontWeight: 400 } }, `显示为“${draft.overlayLabel.trim() || DEFAULTS.overlayLabel} 正在操控”`),
        ),
        h('div', { style: S.label },
          'DeepSeek Harness 窗口',
          h(Select, {
            label: 'DeepSeek Harness 窗口', disabled, value: draft.hostWindow,
            options: [{ value: 'pet', label: '迷你进度卡片（推荐）' }, { value: 'card', label: '缩成右下角置顶悬浮卡片' }, { value: 'minimize', label: '最小化' }, { value: 'keep', label: '保持不变' }],
            onChange: (value: string) => edit('hostWindow', value as Settings['hostWindow']),
          }),
          h('span', { style: { ...S.hint, fontWeight: 400 } }, draft.hostWindow === 'pet' ? '支持拖动、按钮悬停提示、暂停/停止与输入新指令；正文输出时自动切回对话。' : '操控结束或正文开始输出时，恢复 DSH 窗口。'),
        ),
        h('div', { style: S.label },
          '迷你进度卡片样式',
          h(Select, {
            label: '迷你进度卡片样式', disabled: disabled || draft.hostWindow !== 'pet', value: draft.petSize,
            options: [
              { value: 'bar', label: '顶部胶囊（一行思考 + 最近两步，推荐）' },
              { value: 'compact', label: '紧凑小卡片（最省视野 · 单行动作）' },
              { value: 'standard', label: '标准卡片（单行思考 + 操作进度）' },
              { value: 'detailed', label: '详情大卡片（双行思考 + 3 步时间线）' },
            ],
            onChange: (value: string) => edit('petSize', value as Settings['petSize']),
          }),
          h('span', { style: { ...S.hint, fontWeight: 400 } },
            draft.petSize === 'bar'
              ? '屏幕顶部居中的胶囊：思考时图标上出现 … 气泡；点右侧步骤可展开完整思考与步骤；⋯ 菜单里有暂停、跳过等待、输入新指令；橙色按钮停止控制。可拖动。'
              : draft.petSize === 'compact'
              ? '约 320px 宽，只展示当前动作与控制按钮；点展开可临时看详情。'
              : draft.petSize === 'detailed'
                ? '约 484px 宽，默认展示双行思考与最近 3 步时间线（展开可达 8 步）。'
                : '约 420px 宽，平衡视野与信息量，展开可查看多行思考与 5 步时间线。',
          ),
        ),
        h('div', { style: S.label },
          '悬浮卡片透明度',
          h(Select, {
            label: '悬浮卡片透明度', disabled: disabled || (draft.hostWindow !== 'card' && draft.hostWindow !== 'pet'), value: String(draft.cardOpacity),
            options: [
              { value: '100', label: '不透明' },
              { value: '90', label: '90%' },
              { value: '80', label: '80%（默认）' },
              { value: '70', label: '70%' },
              { value: '60', label: '60%' },
              { value: '50', label: '50%：最通透' },
            ],
            onChange: (value: string) => edit('cardOpacity', Number(value)),
          }),
          h('span', { style: { ...S.hint, fontWeight: 400 } }, '鼠标停在卡片上会自动变不透明，方便阅读和点击；AI 截图永远看不到卡片。'),
        ),
        h('div', { style: S.label },
          '文字输入方式',
          h(Select, {
            label: '文字输入方式', disabled, value: draft.typingMode,
            options: [
              { value: 'stream', label: '流式：长文本逐段出现（推荐）' },
              { value: 'type', label: '逐字输入：像人打字，最慢' },
              { value: 'paste', label: '一次粘贴：最快' },
            ],
            onChange: (value: string) => edit('typingMode', value as Settings['typingMode']),
          }),
          h('span', { style: { ...S.hint, fontWeight: 400 } }, '短文字逐字打出；长文本流式按段落粘贴，防止编辑器自动补全打乱排版。'),
        ),
      ),
    ),

    // Yield & Interaction
    h('section', { className: 'dshcu-card' },
      h('div', { style: S.cardHeader }, h('h3', { style: S.cardTitle }, '交互接管与操控体验')),
      h(ToggleRow, { title: '检测到你在操作时暂停', hint: '你打字、点击鼠标或滚动滚轮时 AI 等你停手；你切换了窗口时 AI 先重新看屏幕。纯鼠标移动不会误触。', checked: draft.pauseOnUserInput, disabled, onChange: value => edit('pauseOnUserInput', value) }),
      h(ToggleRow, { title: '向 AI 反馈我的接管操作', hint: '将你接管时点击的控件名称、坐标与窗口（脱敏，绝不记录输入明文与密码）告诉 AI，让它理解你的意图而不是覆盖你的操作。', checked: draft.reportUserActions, disabled: disabled || !draft.pauseOnUserInput, onChange: value => edit('reportUserActions', value) }),
      h(ToggleRow, { title: '坐标点击优先后台控件触发', hint: '默认关闭：坐标点击按截图位置真实点击，最可靠。打开后，坐标左键点击命中原生按钮、复选框或标签页时先尝试后台 UIA 触发（不移动鼠标），但部分应用（如 QQ、微信等 Electron/Qt 界面）里会变慢或点了没反应。', checked: draft.uiaPointClick, disabled, onChange: value => edit('uiaPointClick', value) }),
      h(ToggleRow, { title: '物理点击后还原鼠标位置', hint: '需要真实物理点击时，点击完成后立即把你的鼠标指针还原到原来的位置。', checked: draft.restorePointer, disabled, onChange: value => edit('restorePointer', value) }),
      h(ToggleRow, {
        title: '操作时不深度思考（Beta）',
        hint: '试验功能：开始操作电脑后降低本轮思考强度（每步快约 1 秒），目前仅在 DeepSeek 官方模型生效。',
        checked: draft.quickSteps, disabled, onChange: value => edit('quickSteps', value),
      }),
      h(ToggleRow, { title: '启用本机 Chromium CDP 快车道', hint: '仅在主动开启或填写非 0 端口时连接 127.0.0.1 浏览器调试端口；严格按当前窗口标签匹配，失败自动回退 UIA/OCR，绝不误读其他标签页。', checked: draft.cdpEnabled, disabled, onChange: value => edit('cdpEnabled', value) }),
      h('div', { className: 'dshcu-divider' }),
      h('div', { style: S.grid2 },
        h(NumberField, { label: '停手多久后继续', unit: '毫秒', value: draft.userIdleMs, error: errors.userIdleMs, disabled: disabled || !draft.pauseOnUserInput, onChange: value => edit('userIdleMs', value) }),
        h(NumberField, { label: 'Chromium CDP 端口（0=默认 9222）', unit: '端口', value: draft.cdpPort, error: errors.cdpPort, disabled: disabled || !draft.cdpEnabled, onChange: value => edit('cdpPort', value) }),
      ),
    ),

    // Screenshots
    h('section', { className: 'dshcu-card' },
      h('div', { style: S.cardHeader }, h('h3', { style: S.cardTitle }, '截图与清晰度')),
      h(ToggleRow, { title: '操作后自动回传截图', hint: '省去模型再截一次图的一轮调用；关闭可省 token。画面未变化时自动跳过重复图片。', checked: draft.autoScreenshot, disabled, onChange: value => edit('autoScreenshot', value) }),
      h('div', { style: S.label },
        '自动回传截图清晰度',
        h(Select, {
          label: '自动回传截图清晰度',
          disabled: disabled || !draft.autoScreenshot,
          value: draft.autoScreenshotDetail,
          options: [
            { value: 'standard', label: '标准（与下方分辨率一致）' },
            { value: 'compact', label: '紧凑（自动降一档，省约 30%–40% 字节）' },
          ],
          onChange: (value: string) => edit('autoScreenshotDetail', value as Settings['autoScreenshotDetail']),
        }),
        h('span', { style: { ...S.hint, fontWeight: 400 } }, '紧凑档只降低操作后的自动确认截图；模型显式调用 screenshot / zoom 时仍保持标准清晰度。'),
      ),
      h('div', { style: S.grid2 },
        h(NumberField, { label: '操作后至少等待（画面静止即截图）', unit: '毫秒', value: draft.settleMs, error: errors.settleMs, disabled, onChange: value => edit('settleMs', value) }),
        h(NumberField, { label: '截图最长边', unit: '像素', value: draft.maxLongEdge, error: errors.maxLongEdge, disabled, onChange: value => edit('maxLongEdge', value) }),
        h(NumberField, { label: '截图总像素上限', unit: '百万像素', value: draft.maxMegapixels, error: errors.maxMegapixels, disabled, onChange: value => edit('maxMegapixels', value) }),
        h(NumberField, { label: 'JPEG 质量', unit: '30–100', value: draft.jpegQuality, error: errors.jpegQuality, disabled, onChange: value => edit('jpegQuality', value) }),
      ),
      liveShot
        ? h('div', { className: 'dshcu-metric-bar' },
          h('strong', null, `主屏实际输出 ${liveShot.width}×${liveShot.height}`),
          h('span', { style: S.hint }, `${liveShot.megapixels} MP · ${limitLabel(liveShot.limitedBy)}${liveCompactShot ? `  |  紧凑档 ${liveCompactShot.width}×${liveCompactShot.height}（${liveCompactShot.megapixels} MP）` : ''}`),
        )
        : h('p', { style: S.hint }, '截图越大越清晰、点得越准，但每张图消耗的 token 也越多。最长边与总像素上限同时生效，取更紧的一项。'),
    ),

    h(SkillsCard, { S }),

    // Screenshot cache
    h('section', { className: 'dshcu-card' },
      h('div', { style: S.cardHeader }, h('h3', { style: S.cardTitle }, '截图缓存')),
      h('p', { style: S.hint },
        cache === null ? (cacheBusy ? '正在统计…' : '无法统计截图缓存。')
          : !cache.ok ? `统计失败：${cache.error ?? ''}`
          : `本插件的截图共 ${cache.count} 张，占用 ${mb(cache.bytes)}；其中 ${cache.orphans} 张（${mb(cache.orphanBytes)}）已不再需要（已被新截图替换或所属会话已删除），可以安全清理。`),
      h('div', { style: S.grid2 },
        h(NumberField, { label: '对话里保留的截图', unit: '张（0 = 全部保留）', value: draft.keepScreenshots, error: errors.keepScreenshots, disabled, onChange: value => edit('keepScreenshots', value) }),
      ),
      h('p', { style: S.hint }, '模型每次请求都会重发对话里所有截图。这里只保留最近几张，更早的换成一行文字占位（省 token），文件在几分钟后自动删除；已删除会话的截图在启动后及每 12 小时清理。'),
      h('div', { style: S.actions },
        h('button', {
          type: 'button', className: 'dshcu-btn',
          disabled: cacheBusy || !cache?.orphans, onClick: () => { void cleanCache() },
        }, '立即清理不再需要的截图'),
        h('button', { type: 'button', className: 'dshcu-btn', disabled: cacheBusy, onClick: () => { void refreshCache() } }, cacheBusy ? '统计中…' : '重新统计'),
        cacheNote === null ? null : h('span', { className: 'dshcu-toast', style: cacheNote.kind === 'ok' ? S.ok : S.error }, cacheNote.text),
      ),
    ),

    h('div', { style: S.actions },
      h('button', {
        type: 'button', className: 'dshcu-btn', disabled: disabled,
        onClick: () => { setDraft(draftFrom({})); setDirty(true); setMessage(null) },
      }, '恢复默认'),
      saving ? h('span', { style: S.hint }, '保存中…')
        : dirty && invalid ? h('span', { style: S.error }, '有数值超出范围，改好后自动保存')
        : failed === draft && dirty ? h('button', { type: 'button', className: 'dshcu-btn', onClick: () => { setFailed(null) } }, '重试保存')
        : null,
      message === null || (dirty && invalid) ? null : h('span', { className: 'dshcu-toast', style: message.kind === 'ok' ? S.ok : S.error }, message.text),
    ),

    h(AccentPicker, null),
  )
}

export const inject = ['slots', 'remote', 'remote.settings']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => installAccent(), 'computer-use: accent colour')
  ctx.effect(() => registerNavIcon('电脑控制'), 'computer-use: settings nav icon')
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: ENTRY_ID,
    order: 61,
    label: () => '电脑控制',
  }, () => h(ComputerUseSection, { ctx })))
  const ComposerPill = createComposerPill(listener => ctx.remote.$on?.('settings/document-updated', (ns: unknown) => {
    if (ns === ENTRY_ID) listener()
  }))
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left',
    id: ENTRY_ID,
    order: 40,
  }, props => h(ComposerPill, props as { sessionId?: string })))
  ctx.inject?.(['inputTriggers'], scope => {
    registerWindowReferenceSource(scope as Parameters<typeof registerWindowReferenceSource>[0])
  })
  ctx.inject?.(['uiWorkspace'], scope => {
    scope.effect(() => {
      uiWorkspace = scope.uiWorkspace
      return () => { uiWorkspace = undefined }
    }, 'computer-use: workspace navigation')
  })
}
