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
import type { Settings } from '../computer.js'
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

interface ClientContext {
  effect(execute: () => (() => void) | void, label?: string): void
  inject?(deps: string[], callback: (scope: { effect(fn: () => (() => void) | void, label?: string): void; inputTriggers?: unknown }) => void): void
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
  cardOpacity: number
  typingMode: Settings['typingMode']
  quickSteps: boolean
  pauseOnUserInput: boolean
  userIdleMs: string
  autoScreenshot: boolean
  autoScreenshotDetail: Settings['autoScreenshotDetail']
  settleMs: string
  maxLongEdge: string
  maxMegapixels: string
  jpegQuality: string
  elementFirstClick: boolean
  restorePointer: boolean
  protectPasswords: boolean
  windowChangeGuard: boolean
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
    cardOpacity: s.cardOpacity,
    typingMode: s.typingMode,
    quickSteps: s.quickSteps,
    pauseOnUserInput: s.pauseOnUserInput,
    userIdleMs: String(s.userIdleMs),
    autoScreenshot: s.autoScreenshot,
    autoScreenshotDetail: s.autoScreenshotDetail,
    settleMs: String(s.settleMs),
    maxLongEdge: String(s.maxLongEdge),
    maxMegapixels: String(Math.round(s.maxPixels / 10_000) / 100),
    jpegQuality: String(s.jpegQuality),
    elementFirstClick: s.elementFirstClick,
    restorePointer: s.restorePointer,
    protectPasswords: s.protectPasswords,
    windowChangeGuard: s.windowChangeGuard,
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
    cardOpacity: d.cardOpacity,
    typingMode: d.typingMode,
    quickSteps: d.quickSteps,
    pauseOnUserInput: d.pauseOnUserInput,
    userIdleMs: Math.round(Number(d.userIdleMs)),
    autoScreenshot: d.autoScreenshot,
    autoScreenshotDetail: d.autoScreenshotDetail,
    settleMs: Math.round(Number(d.settleMs)),
    maxLongEdge: Math.round(Number(d.maxLongEdge)),
    maxPixels: Math.round(Number(d.maxMegapixels) * 1_000_000),
    jpegQuality: Math.round(Number(d.jpegQuality)),
    elementFirstClick: d.elementFirstClick,
    restorePointer: d.restorePointer,
    protectPasswords: d.protectPasswords,
    windowChangeGuard: d.windowChangeGuard,
    cdpPort: Math.round(Number(d.cdpPort)),
  }
}

const S: Record<string, React.CSSProperties> = {
  page: { display: 'grid', gap: 20, maxWidth: 880, paddingBottom: 32, color: 'var(--dsw-alias-label-primary, inherit)' },
  title: { margin: 0, fontSize: 20, fontWeight: 600 },
  subtitle: { margin: '6px 0 0', fontSize: 13, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary, #666)' },
  card: { display: 'grid', gap: 14, padding: 16, borderRadius: 'var(--dsw-radius-lg, 12px)', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.25))' },
  cardTitle: { margin: 0, fontSize: 15, fontWeight: 600 },
  hint: { margin: 0, fontSize: 12, lineHeight: 1.55, color: 'var(--dsw-alias-label-tertiary, #888)' },
  label: { display: 'grid', gap: 6, fontSize: 13, fontWeight: 500 },
  grid2: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 },
  input: { boxSizing: 'border-box', width: '100%', padding: '8px 10px', fontSize: 13, borderRadius: 'var(--dsw-radius-md, 8px)', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3))', background: 'transparent', color: 'inherit' },
  toggleRow: { display: 'flex', gap: 12, alignItems: 'flex-start', justifyContent: 'space-between' },
  toggleText: { display: 'grid', gap: 4, fontSize: 13, fontWeight: 500 },
  error: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary, #d33)' },
  ok: { fontSize: 12, color: 'var(--dsw-alias-state-success-primary, #2a2)' },
  actions: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' },
  primary: { padding: '7px 16px', fontSize: 13, borderRadius: 'var(--dsw-radius-md, 8px)', border: `1px solid ${ACCENT}`, background: ACCENT, color: ACCENT_INK, cursor: 'pointer' },
  secondary: { padding: '7px 14px', fontSize: 13, borderRadius: 'var(--dsw-radius-md, 8px)', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3))', background: 'transparent', color: 'inherit', cursor: 'pointer' },
  statusLine: { display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 },
  dot: { width: 8, height: 8, borderRadius: 4, flex: '0 0 auto' },
}

function Switch({ checked, disabled, label, onChange }: { checked: boolean; disabled: boolean; label: string; onChange(value: boolean): void }) {
  return h('button', {
    type: 'button', role: 'switch', 'aria-checked': checked, 'aria-label': label, disabled,
    onClick: () => onChange(!checked),
    style: {
      flex: '0 0 auto', width: 40, height: 22, borderRadius: 11, border: 'none', padding: 2, cursor: disabled ? 'default' : 'pointer',
      background: checked ? ACCENT : 'var(--dsw-alias-border-l3, rgba(127,127,127,.35))', opacity: disabled ? 0.5 : 1, transition: 'background .15s',
    },
  }, h('span', { style: { display: 'block', width: 18, height: 18, borderRadius: 9, background: checked ? ACCENT_INK : '#fff', transform: checked ? 'translateX(18px)' : 'none', transition: 'transform .15s' } }))
}

function ToggleRow({ title, hint, checked, disabled, onChange }: { title: string; hint: string; checked: boolean; disabled: boolean; onChange(value: boolean): void }) {
  return h('div', { style: S.toggleRow },
    h('div', { style: S.toggleText }, title, h('span', { style: { ...S.hint, fontWeight: 400 } }, hint)),
    h(Switch, { checked, disabled, label: title, onChange }),
  )
}

function NumberField({ label, unit, value, error, disabled, onChange }: { label: string; unit: string; value: string; error: string | undefined; disabled: boolean; onChange(value: string): void }) {
  return h('label', { style: S.label },
    label,
    h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
      h('input', { style: S.input, inputMode: 'decimal', value, disabled, onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange(e.target.value) }),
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
    h('style', null, selectCss),
    h('div', null,
      h('h2', { style: S.title }, '电脑控制'),
      h('p', { style: S.subtitle }, '让 AI 看屏幕、点鼠标、敲键盘操控这台 Windows 电脑。操控时屏幕四周泛起橙色光晕；按 Esc 暂停 / 继续，点提示条上的“停止”结束本轮。'),
    ),
    view === undefined ? h('div', { style: S.error }, '没有找到本插件的设置项（插件可能未启用）。') : null,
    view !== undefined && !writable ? h('div', { style: S.error }, '当前设置为只读。') : null,

    // Status
    h('section', { style: S.card },
      h('h3', { style: S.cardTitle }, '运行状态'),
      h('div', { style: S.statusLine },
        h('span', { style: { ...S.dot, background: status === null ? '#999' : helperOk ? '#2a2' : '#d33' } }),
        status === null ? '无法获取状态' : helperOk ? (status.controlling ? '正在操控电脑' : '就绪') : `控制组件不可用：${status.error ?? ''}`,
        status?.version ? h('span', { style: { ...S.hint, marginLeft: 4 } }, `v${status.version}`) : null,
      ),
      primary ? h('p', { style: S.hint }, `主屏幕 ${primary.width}×${primary.height}（${Math.round(primary.dpi / 96 * 100)}% 缩放），发给模型的截图为 ${primary.shot.width}×${primary.shot.height}。`) : null,
      status && status.displays.length > 1 ? h('p', { style: S.hint }, `共 ${status.displays.length} 块显示器，模型可用 switch_display 切换。`) : null,
      updateInfo
        ? h('p', { style: updateInfo.error ? S.error : updateInfo.hasUpdate ? S.ok : S.hint },
          updateInfo.error
            ? `检查更新失败：${updateInfo.error}`
            : updateInfo.hasUpdate
              ? `发现新版本 v${updateInfo.latest}（当前 v${updateInfo.current}，来源 ${updateInfo.source}），可在「插件」页更新。`
              : `已是最新版本 v${updateInfo.current}（${updateInfo.source ?? 'npm'}）。`)
        : null,
      h('div', { style: S.actions },
        h('button', { type: 'button', style: S.secondary, onClick: () => { void preview() } }, '预览效果'),
        h('button', { type: 'button', style: S.secondary, onClick: () => { void refreshStatus() } }, '刷新状态'),
        h('button', { type: 'button', style: S.secondary, disabled: updateBusy, onClick: () => { void checkUpdate() } }, updateBusy ? '检查中…' : '检查更新'),
        h('button', { type: 'button', style: S.secondary, onClick: () => { void exportDiagnostics() } }, '导出诊断报告'),
        h('span', { style: S.hint }, '预览 4 秒：按已保存的设置显示光晕与提示条/进度卡片；诊断报告已脱敏，不含输入文本与截图。'),
      ),
    ),

    // Access
    h('section', { style: S.card },
      h('h3', { style: S.cardTitle }, '授权'),
      h('div', { style: S.label },
        '会话启用方式',
        h(Select, {
          label: '会话启用方式', disabled, value: draft.sessionMode,
          options: [
            { value: 'off', label: '按会话开启（默认关闭，推荐）' },
            { value: 'on', label: '新会话默认开启（保留输入框开关）' },
            { value: 'always', label: '总是开启（所有会话启用，隐藏输入框开关）' },
          ],
          onChange: (value: string) => edit('sessionMode', value as Settings['sessionMode']),
        }),
        h('span', { style: { ...S.hint, fontWeight: 400 } },
          draft.sessionMode === 'always'
            ? '所有会话始终开启电脑控制，不再在输入框左下角显示「电脑控制」胶囊按钮，界面更简洁。'
            : draft.sessionMode === 'on'
              ? '新会话默认开启电脑控制；仍会在输入框左下角显示「电脑控制」胶囊，可针对单个会话关闭或用 /cu 切换。'
              : '普通对话默认不加载桌面工具与系统提示；需要在输入框左下角点击「电脑控制」胶囊或输入 /cu on 为当前会话按需开启，子代理自动继承。',
        ),
      ),
      h('div', { style: S.label },
        '授权方式',
        h(Select, {
          label: '授权方式', disabled, value: draft.accessMode,
          options: [{ value: 'per-app', label: '按应用授权（每个会话由你批准要操控的应用）' }, { value: 'allow-all', label: '全部允许（不弹审批）' }],
          onChange: (value: string) => edit('accessMode', value as Settings['accessMode']),
        }),
        h('span', { style: { ...S.hint, fontWeight: 400 } }, '会话权限为“完全权限”或“自动审查”时不弹审批，按应用授权会自动批准。无论哪种方式，DeepSeek Harness 自己的窗口都不会被操作。'),
      ),
      h('label', { style: S.label },
        '禁止操控的应用',
        h('textarea', {
          style: { ...S.input, minHeight: 72, resize: 'vertical' }, value: draft.blockedApps, disabled, spellCheck: false,
          placeholder: '每行一个，名称或 exe，例如：\nalipay\n网银助手',
          onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => edit('blockedApps', e.target.value),
        }),
        h('span', { style: { ...S.hint, fontWeight: 400 } }, '1Password、Bitwarden、KeePass 等常见密码管理器始终禁止。'),
      ),
      h(ToggleRow, {
        title: '密码框硬保护',
        hint: '检测 UIA IsPassword 与 Win32 ES_PASSWORD 结构位：自动脱敏密码框内容为 [password]，并拒绝向密码框自动输入文本。',
        checked: draft.protectPasswords,
        disabled,
        onChange: value => edit('protectPasswords', value),
      }),
      h(ToggleRow, {
        title: '窗口位移 / 遮挡防误点',
        hint: '坐标点击前核对前台窗口自上次截图后是否移动/缩放或被新弹窗遮挡，发生变化时阻止盲点并提示模型先重看屏幕。',
        checked: draft.windowChangeGuard,
        disabled,
        onChange: value => edit('windowChangeGuard', value),
      }),
    ),

    // Look
    h('section', { style: S.card },
      h('h3', { style: S.cardTitle }, '操控时的显示'),
      h(ToggleRow, { title: '橙色光晕与提示条', hint: '不会出现在模型看到的截图里。', checked: draft.overlay, disabled, onChange: value => edit('overlay', value) }),
      h('div', { style: S.grid2 },
        h('label', { style: S.label },
          '提示条名称',
          h('input', { style: S.input, value: draft.overlayLabel, disabled, maxLength: 40, onChange: (e: React.ChangeEvent<HTMLInputElement>) => edit('overlayLabel', e.target.value) }),
          h('span', { style: { ...S.hint, fontWeight: 400 } }, `显示为“${draft.overlayLabel.trim() || DEFAULTS.overlayLabel} 正在操控你的电脑”`),
        ),
        h('div', { style: S.label },
          'DeepSeek Harness 窗口',
          h(Select, {
            label: 'DeepSeek Harness 窗口', disabled, value: draft.hostWindow,
            options: [{ value: 'pet', label: '迷你进度卡片（推荐）' }, { value: 'card', label: '缩成右下角置顶悬浮卡片' }, { value: 'minimize', label: '最小化' }, { value: 'keep', label: '保持不变' }],
            onChange: (value: string) => edit('hostWindow', value as Settings['hostWindow']),
          }),
          h('span', { style: { ...S.hint, fontWeight: 400 } }, draft.hostWindow === 'pet' ? '卡片上方显示思考，下方显示操作。可拖动、暂停或停止。正文开始输出时，回到 DSH 对话。' : '操控结束或正文开始输出时，恢复 DSH 窗口。'),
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
          h('span', { style: { ...S.hint, fontWeight: 400 } }, '半透明卡片可以透过它看清下面的操作过程；鼠标停在卡片上会变回不透明，方便阅读和点击。AI 的截图本来就看不到卡片。'),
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
          h('span', { style: { ...S.hint, fontWeight: 400 } }, '短文字都会逐字打出来。长文本逐字输入在 Typora、Obsidian、Word 等编辑器里可能被自动补全括号、自动续列表打乱；流式按段落粘贴，既看得到过程又不会乱。'),
        ),
      ),
    ),

    // Speed
    h('section', { style: S.card },
      h('h3', { style: S.cardTitle }, '速度'),
      h(ToggleRow, {
        title: '操作时不深度思考（Beta）',
        hint: '试验功能，一般不用开。开始操作电脑后，本轮改用模型的最低思考强度，每一步快约 1 秒；任务开头的规划和之后的对话仍按会话里选的思考强度。代价：不思考时模型更容易出错、多走几步，本轮的回复文字会整段出现而不是逐字流出。目前只在 DeepSeek 官方模型上有效。',
        checked: draft.quickSteps, disabled, onChange: value => edit('quickSteps', value),
      }),
    ),

    // Yield to the user
    h('section', { style: S.card },
      h('h3', { style: S.cardTitle }, '让出控制'),
      h(ToggleRow, { title: '检测到你在操作时暂停', hint: '你用键盘打字时 AI 等你停手；你切换了窗口时 AI 先重新看屏幕。鼠标移动不会触发。', checked: draft.pauseOnUserInput, disabled, onChange: value => edit('pauseOnUserInput', value) }),
      h(ToggleRow, { title: '坐标点击优先后台控件触发', hint: '坐标左键点击命中原生按钮、复选框或标签页时，优先走后台 UIA 语义触发，不移动真实鼠标也不抢焦点。', checked: draft.elementFirstClick, disabled, onChange: value => edit('elementFirstClick', value) }),
      h(ToggleRow, { title: '物理点击后还原鼠标位置', hint: '需要真实物理点击时，点击完成后立即把你的鼠标指针还原到原来的位置。', checked: draft.restorePointer, disabled, onChange: value => edit('restorePointer', value) }),
      h('div', { style: S.grid2 },
        h(NumberField, { label: '停手多久后继续', unit: '毫秒', value: draft.userIdleMs, error: errors.userIdleMs, disabled: disabled || !draft.pauseOnUserInput, onChange: value => edit('userIdleMs', value) }),
        h(NumberField, { label: '可选 Chromium CDP 端口（0=自动探测 9222/9229）', unit: '端口', value: draft.cdpPort, error: errors.cdpPort, disabled, onChange: value => edit('cdpPort', value) }),
      ),
    ),

    // Screenshots
    h('section', { style: S.card },
      h('h3', { style: S.cardTitle }, '截图'),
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
        h(NumberField, { label: '操作后至少等待（之后画面静止即截图，最多约 2.5 秒）', unit: '毫秒', value: draft.settleMs, error: errors.settleMs, disabled, onChange: value => edit('settleMs', value) }),
        h(NumberField, { label: '截图最长边', unit: '像素', value: draft.maxLongEdge, error: errors.maxLongEdge, disabled, onChange: value => edit('maxLongEdge', value) }),
        h(NumberField, { label: '截图总像素上限', unit: '百万像素', value: draft.maxMegapixels, error: errors.maxMegapixels, disabled, onChange: value => edit('maxMegapixels', value) }),
        h(NumberField, { label: 'JPEG 质量', unit: '30–100', value: draft.jpegQuality, error: errors.jpegQuality, disabled, onChange: value => edit('jpegQuality', value) }),
      ),
      liveShot
        ? h('p', { style: S.hint }, `当前主屏实际输出：${liveShot.width}×${liveShot.height}（${liveShot.megapixels} MP，${limitLabel(liveShot.limitedBy)}）${liveCompactShot ? `；紧凑档：${liveCompactShot.width}×${liveCompactShot.height}（${liveCompactShot.megapixels} MP）` : ''}。最长边与总像素上限同时生效，取更紧的一项。`)
        : h('p', { style: S.hint }, '截图越大越清晰、点得越准，但每张图消耗的 token 也越多。最长边与总像素上限同时生效，取更紧的一项；默认值（最长边 1366、1.15 百万像素）适合大多数模型。'),
    ),

    h(SkillsCard, { S }),

    // Screenshot cache
    h('section', { style: S.card },
      h('h3', { style: S.cardTitle }, '截图缓存'),
      h('p', { style: S.hint },
        cache === null ? (cacheBusy ? '正在统计…' : '无法统计截图缓存。')
          : !cache.ok ? `统计失败：${cache.error ?? ''}`
          : `本插件的截图共 ${cache.count} 张，占用 ${mb(cache.bytes)}；其中 ${cache.orphans} 张（${mb(cache.orphanBytes)}）所属会话已删除，可以安全清理。`),
      h('p', { style: S.hint }, '截图作为附件保存在会话历史里。仍在会话中的截图不会被删除：删除后继续那个会话会直接报错。删除会话后，它留下的截图会在启动 DeepSeek Harness 几分钟后及之后每 12 小时自动清理，也可以在这里立即清理。'),
      h('div', { style: S.actions },
        h('button', {
          type: 'button', style: { ...S.secondary, opacity: cacheBusy || !cache?.orphans ? 0.5 : 1 },
          disabled: cacheBusy || !cache?.orphans, onClick: () => { void cleanCache() },
        }, '清理已删除会话的截图'),
        h('button', { type: 'button', style: S.secondary, disabled: cacheBusy, onClick: () => { void refreshCache() } }, cacheBusy ? '统计中…' : '重新统计'),
        cacheNote === null ? null : h('span', { style: cacheNote.kind === 'ok' ? S.ok : S.error }, cacheNote.text),
      ),
    ),

    h('div', { style: S.actions },
      h('button', {
        type: 'button', style: S.secondary, disabled: disabled,
        onClick: () => { setDraft(draftFrom({})); setDirty(true); setMessage(null) },
      }, '恢复默认'),
      saving ? h('span', { style: S.hint }, '保存中…')
        : dirty && invalid ? h('span', { style: S.error }, '有数值超出范围，改好后自动保存')
        : failed === draft && dirty ? h('button', { type: 'button', style: S.secondary, onClick: () => { setFailed(null) } }, '重试保存')
        : null,
      message === null || (dirty && invalid) ? null : h('span', { style: message.kind === 'ok' ? S.ok : S.error }, message.text),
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
}
