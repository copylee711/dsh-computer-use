/**
 * @copylee/dsh-computer-use host bundle: Claude-style computer use for the
 * Windows desktop — screenshots in, mouse and keyboard out, per-app grants
 * through DSH approvals, and an orange "DeepSeek is using your computer"
 * overlay that a physical Esc dismisses.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from './system-prompt-service.js'
import { AccessControl, normalizeApp, type AccessMode } from './access.js'
import { BackendStatsStore } from './backend-stats.js'
import { Computer, type AutoScreenshotDetail, type CallContext, type SessionMode, type Settings, type TypingMode, type WorkMode } from './computer.js'
import { DiagnosticsLog, summarizeToolAction } from './diagnostics.js'
import { HelperClient, helperAssetPath } from './helper-client.js'
import { ElevatedHelperClient } from './elevated-helper.js'
import { MacroStore } from './macros.js'
import { NativeHelper } from './native/native-helper.js'
import { OverlayController, type CancellableAgent, type HostWindowMode, type PetCardSize, type StreamFrame } from './overlay.js'
import { promptText } from './prompt.js'
import { demoMessage, sketchContent } from './collab.js'
import { SkillStore } from './skills.js'
import { resolveConfig } from './settings.js'
import { isOperating, lowestEffort, retryMalformed } from './effort.js'
import { DIAGNOSTICS_ROUTE, PREVIEW_ROUTE, SCREENSHOTS_CLEAN_ROUTE, SCREENSHOTS_ROUTE, SESSION_ROUTE, STATUS_ROUTE, SKILLS_ROUTE, UPDATE_ROUTE, WINDOWS_ROUTE, EXTENSION_ROUTE, extensionRoute, diagnosticsRoute, sessionRoute, skillsRoute, previewRoute, screenshotsCleanRoute, screenshotsRoute, statusRoute, updateRoute, windowsRoute } from './routes.js'
import { ScreenshotCache } from './screenshots.js'
import { offloadOldScreenshots, type RetentionSession } from './retention.js'
import { SessionGate, parentSessionChain, type AgentLineageLike, type AgentRegistryLike } from './sessions.js'
import { createTools } from './tools.js'
import { AgentBrowser } from './browser/agent-browser.js'
import { BrowserLanes } from './browser/lane.js'
import { ExtensionBridge, refreshExtensionInstall } from './browser/extension-bridge.js'
import { DesktopRouter } from './hidden-desktop.js'
import { isHostWindow as isHostWin } from './access.js'

function readPluginVersion(): string {
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const parsed = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as { version?: unknown }
      if (typeof parsed.version === 'string' && parsed.version.trim() !== '') return parsed.version
    } catch { /* try next */ }
  }
  return '0.0.0'
}

const PLUGIN_VERSION = readPluginVersion()

/** Parse `/cu [on|off|toggle|status|reset|stop|revoke <app>]` arguments into an action. */
export function parseCuCommand(rawInput: string): 'on' | 'off' | 'toggle' | 'status' | 'reset' | 'stop' | 'revoke' | 'invalid' {
  const parts = rawInput.trim().split(/\s+/).filter(Boolean)
  const token = (parts[0] ?? '').toLowerCase()
  if (token === '' || token === 'status') return 'status'
  if (token === 'on' || token === 'enable' || token === 'enabled' || token === 'true' || token === '1') return 'on'
  if (token === 'off' || token === 'disable' || token === 'disabled' || token === 'false' || token === '0') return 'off'
  if (token === 'toggle') return 'toggle'
  if (token === 'reset' || token === 'default') return 'reset'
  if (token === 'stop' || token === 'cancel' || token === 'abort') return 'stop'
  if (token === 'revoke' || token === 'ungrant') return 'revoke'
  return 'invalid'
}

/** Parse `/interactive [on|off|status]` (no argument turns it on). */
export function parseInteractiveCommand(rawInput: string): 'on' | 'off' | 'status' | 'invalid' {
  const token = (rawInput.trim().split(/ +/)[0] ?? '').toLowerCase()
  if (token === '' || token === 'on' || token === 'enable' || token === 'start') return 'on'
  if (token === 'off' || token === 'disable' || token === 'stop') return 'off'
  if (token === 'status') return 'status'
  return 'invalid'
}

/** Extract the app name argument after `/cu revoke ...` (empty means all granted apps). */
export function parseCuRevokeTarget(rawInput: string): string {
  return rawInput.trim().replace(/^(revoke|ungrant)\s*/i, '').trim()
}

export { DEFAULTS, ENTRY_ID, resolveConfig } from './settings.js'

export const name = '@copylee/dsh-computer-use'
export const inject = ['tools', 'attachments']

export interface Config {
  harnessUrl?: string
  accessMode?: AccessMode
  sessionMode?: SessionMode
  /** @deprecated replaced by sessionMode: 'on' */
  defaultSessionEnabled?: boolean
  overlay?: boolean
  overlayLabel?: string
  hostWindow?: HostWindowMode
  petStyle?: 'bar' | 'card' | 'compact' | 'detailed'
  /** Legacy: superseded by petStyle. */
  petSize?: PetCardSize
  cardOpacity?: number
  /** @deprecated replaced by hostWindow: 'minimize' */
  minimizeHostWindow?: boolean
  autoScreenshot?: boolean
  autoScreenshotDetail?: AutoScreenshotDetail
  settleMs?: number
  maxLongEdge?: number
  maxPixels?: number
  jpegQuality?: number
  keepScreenshots?: number
  blockedApps?: string[]
  pauseOnUserInput?: boolean
  reportUserActions?: boolean
  userIdleMs?: number
  typingMode?: TypingMode
  quickSteps?: boolean
  nativeHelper?: boolean
  uiaPointClick?: boolean
  restorePointer?: boolean
  protectPasswords?: boolean
  windowChangeGuard?: boolean
  handOff?: boolean
  workMode?: WorkMode
  browserLane?: 'auto' | 'agent' | 'extension' | 'off'
  agentBrowser?: 'auto' | 'chrome' | 'edge'
  cdpEnabled?: boolean
  cdpPort?: number
}


export const Config: z<Config> = z.object({
  harnessUrl: z.string().default('').volatile().i18n({
    'zh-CN': { $description: 'DSH Web GUI 地址。留空时使用本地 Web 服务端口。反代或自定义域名请填写实际访问地址。' },
    'en-US': { $description: 'DSH Web GUI URL. Leave blank to use the local Web server port. Set the actual URL when using a reverse proxy or custom domain.' },
  }),
  accessMode: z.union([
    z.const('per-app').i18n({ 'zh-CN': { $description: '按应用授权（每个会话由你批准要操控的应用）' }, 'en-US': { $description: 'Per app (approve the apps each session)' } }),
    z.const('allow-all').i18n({ 'zh-CN': { $description: '全部允许（不弹审批）' }, 'en-US': { $description: 'Allow all apps (no approval)' } }),
  ]).default('per-app').volatile().i18n({
    'zh-CN': { $description: '授权方式。无论哪种，DeepSeek Harness 自身窗口和下方“禁止操控的应用”都不会被操作。' },
    'en-US': { $description: 'Access mode. DeepSeek Harness itself and blocked apps are never controlled.' },
  }),
  sessionMode: z.union([
    z.const('off').i18n({ 'zh-CN': { $description: '按会话开启（默认关闭，推荐）：在输入框左下角显示「电脑控制」开关' }, 'en-US': { $description: 'Per session (default off, recommended): show the composer pill toggle' } }),
    z.const('on').i18n({ 'zh-CN': { $description: '新会话默认开启（保留输入框开关，可按会话关闭）' }, 'en-US': { $description: 'Default on for new sessions (keep the composer pill toggle)' } }),
    z.const('always').i18n({ 'zh-CN': { $description: '总是开启（所有会话启用，隐藏输入框左下角开关）' }, 'en-US': { $description: 'Always on for all sessions (hide the composer pill)' } }),
  ]).default('off').volatile().i18n({
    'zh-CN': { $description: '会话启用方式：控制新会话是否默认开启电脑控制，以及是否在输入框左下角显示「电脑控制」胶囊开关。' },
    'en-US': { $description: 'Session activation mode: whether computer use defaults on and whether the composer pill is shown.' },
  }),
  defaultSessionEnabled: z.boolean().default(false).volatile().i18n({
    'zh-CN': { $description: '（兼容旧配置）已被「会话启用方式」取代。' },
    'en-US': { $description: '(Legacy) Superseded by sessionMode.' },
  }),
  overlay: z.boolean().default(true).volatile().i18n({
    'zh-CN': { $description: '控制时显示橙色光晕边框和顶部提示条（不会出现在截图里，按 Esc 可停止）' },
    'en-US': { $description: 'Show the orange glow and status pill while controlling (hidden from screenshots; Esc stops)' },
  }),
  overlayLabel: z.string().default('DeepSeek Harness').volatile().i18n({
    'zh-CN': { $description: '提示条名称：“<名称> 正在操控你的电脑”' },
    'en-US': { $description: 'Name in the pill: "<name> 正在操控你的电脑"' },
  }),
  hostWindow: z.union([
    z.const('pet').i18n({ 'zh-CN': { $description: '最小化，改用右下角迷你进度卡片（思考与操作时间线）' }, 'en-US': { $description: 'Minimize it and show a mini progress card (reasoning and action timeline)' } }),
    z.const('card').i18n({ 'zh-CN': { $description: '缩成右下角置顶悬浮卡片' }, 'en-US': { $description: 'Shrink to an always-on-top card' } }),
    z.const('minimize').i18n({ 'zh-CN': { $description: '最小化' }, 'en-US': { $description: 'Minimize' } }),
    z.const('keep').i18n({ 'zh-CN': { $description: '保持不变' }, 'en-US': { $description: 'Leave it as is' } }),
  ]).default('pet').volatile().i18n({
    'zh-CN': { $description: '操控期间 DeepSeek Harness 窗口怎么摆放（结束后自动恢复原尺寸和位置）' },
    'en-US': { $description: 'What to do with the DeepSeek Harness window while controlling (restored afterwards)' },
  }),
  petStyle: z.union([
    z.const('bar').i18n({ 'zh-CN': { $description: '顶部胶囊（图标 + 一行滚动思考 + 最近两步，推荐）' }, 'en-US': { $description: 'Top bar (icon, one scrolling line of reasoning, the last two steps; recommended)' } }),
    z.const('card').i18n({ 'zh-CN': { $description: '标准卡片（单行思考 + 操作进度）' }, 'en-US': { $description: 'Standard card (one-line thinking + action breadcrumb)' } }),
    z.const('compact').i18n({ 'zh-CN': { $description: '紧凑小卡片（最省视野，单行当前操作）' }, 'en-US': { $description: 'Compact card (minimal footprint, current action line only)' } }),
    z.const('detailed').i18n({ 'zh-CN': { $description: '详情大卡片（双行思考 + 最近 3 步时间线）' }, 'en-US': { $description: 'Detailed card (two-line thinking + recent 3-step timeline)' } }),
  ]).volatile().i18n({
    'zh-CN': { $description: '迷你进度卡片样式（留空时按旧的 petSize 迁移：原默认的标准卡片换成顶部胶囊）' },
    'en-US': { $description: 'Style of the mini progress card' },
  }),
  petSize: z.union([
    z.const('bar').i18n({ 'zh-CN': { $description: '顶部胶囊' }, 'en-US': { $description: 'Top bar' } }),
    z.const('compact').i18n({ 'zh-CN': { $description: '紧凑小卡片（最省视野，单行当前操作）' }, 'en-US': { $description: 'Compact (minimal footprint, current action line only)' } }),
    z.const('standard').i18n({ 'zh-CN': { $description: '标准卡片（单行思考 + 操作进度）' }, 'en-US': { $description: 'Standard card (one-line thinking + action breadcrumb)' } }),
    z.const('detailed').i18n({ 'zh-CN': { $description: '详情大卡片（双行思考 + 最近 3 步时间线）' }, 'en-US': { $description: 'Detailed (two-line thinking + recent 3-step timeline)' } }),
  ]).default('bar').volatile().i18n({
    'zh-CN': { $description: '（兼容旧配置）已被「迷你进度卡片样式」取代。' },
    'en-US': { $description: '(Legacy) Superseded by petStyle.' },
  }),
  cardOpacity: z.natural().min(30).max(100).default(80).volatile().i18n({
    'zh-CN': { $description: '悬浮卡片不透明度（%）：调低可透过卡片看清下面的操作过程；鼠标停在卡片上时变为不透明' },
    'en-US': { $description: 'Card opacity (%): lower lets you watch the work underneath; it turns opaque while the pointer rests on it' },
  }),
  typingMode: z.union([
    z.const('stream').i18n({ 'zh-CN': { $description: '流式：长文本按段落逐段粘贴，看得到一段段出现（推荐）' }, 'en-US': { $description: 'Stream: paste long text paragraph by paragraph (recommended)' } }),
    z.const('type').i18n({ 'zh-CN': { $description: '逐字输入：像人打字，慢；Markdown 编辑器里可能被自动格式化打乱' }, 'en-US': { $description: 'Type key by key: like a person, slow; Markdown editors may auto-format it' } }),
    z.const('paste').i18n({ 'zh-CN': { $description: '一次粘贴：最快' }, 'en-US': { $description: 'Paste at once: fastest' } }),
  ]).default('stream').volatile().i18n({
    'zh-CN': { $description: '文字输入方式' },
    'en-US': { $description: 'How text is entered' },
  }),
  quickSteps: z.boolean().default(false).volatile().i18n({
    'zh-CN': { $description: '（Beta）操作电脑的那一轮用模型的最低思考强度（每步更快）；其余沿用会话的思考强度' },
    'en-US': { $description: '(Beta) Use the model\'s lowest reasoning effort for the requests in the middle of operating the computer (faster steps); other requests keep the session\'s effort' },
  }),
  autoScreenshot: z.boolean().default(true).volatile().i18n({
    'zh-CN': { $description: '每次操作后自动回传截图（省去一轮调用）' },
    'en-US': { $description: 'Return a screenshot after every action (saves a round trip)' },
  }),
  autoScreenshotDetail: z.union([
    z.const('standard').i18n({ 'zh-CN': { $description: '标准（使用上方截图分辨率与质量）' }, 'en-US': { $description: 'Standard (use the full screenshot limits below)' } }),
    z.const('compact').i18n({ 'zh-CN': { $description: '紧凑（自动降一档，省约 30%–40% 字节；显式 screenshot / zoom 仍保持标准清晰度）' }, 'en-US': { $description: 'Compact (downscale auto-screenshots to save ~30-40% bytes; explicit screenshot/zoom keep full clarity)' } }),
  ]).default('standard').volatile().i18n({
    'zh-CN': { $description: '操作后自动回传截图的清晰度档位' },
    'en-US': { $description: 'Detail tier for automatic post-action screenshots' },
  }),
  settleMs: z.natural().max(5000).default(400).volatile().i18n({
    'zh-CN': { $description: '操作后至少等待的毫秒数；之后画面静止即截图（最多约 2.5 秒）' },
    'en-US': { $description: 'Minimum wait after an action; then the screenshot is taken once the screen stops changing (up to ~2.5 s)' },
  }),
  maxLongEdge: z.natural().min(640).max(3840).default(1366).volatile().i18n({
    'zh-CN': { $description: '截图最长边像素（越大越清晰、越费 token）' },
    'en-US': { $description: 'Screenshot long-edge limit in pixels' },
  }),
  maxPixels: z.natural().min(300_000).max(8_000_000).default(1_150_000).volatile().i18n({
    'zh-CN': { $description: '截图总像素上限' },
    'en-US': { $description: 'Screenshot total pixel limit' },
  }),
  jpegQuality: z.natural().min(30).max(100).default(70).volatile().i18n({
    'zh-CN': { $description: '截图 JPEG 质量' },
    'en-US': { $description: 'Screenshot JPEG quality' },
  }),
  keepScreenshots: z.natural().min(0).max(20).default(2).volatile().i18n({
    'zh-CN': { $description: '对话里保留几张截图给模型看（含最新一张）。更早的截图换成一行文字占位，不再随每次请求重发，几分钟后从磁盘删除。0 = 全部保留（旧行为）' },
    'en-US': { $description: 'Screenshots kept as images in a conversation (including the latest). Older ones become a one-line text placeholder, are no longer resent with every request, and are deleted from disk a few minutes later. 0 keeps all (old behaviour)' },
  }),
  pauseOnUserInput: z.boolean().default(true).volatile().i18n({
    'zh-CN': { $description: '检测到你在操作时让出控制：你用键盘打字或点击鼠标/滚轮时暂停、停手后继续；你切换或打开了新窗口时，AI 重新看屏幕再决定（纯鼠标移动不会触发）' },
    'en-US': { $description: 'Yield to you: pause while you type or click/scroll physically, and re-check the screen when you switch windows (pure mouse movement is ignored)' },
  }),
  reportUserActions: z.boolean().default(true).volatile().i18n({
    'zh-CN': { $description: '将你接管期间的脱敏操作摘要（点击了哪个窗口的哪个控件与坐标、滚动或按键输入，绝不记录输入明文与密码）反馈给模型，帮助它理解你的意图' },
    'en-US': { $description: 'Report sanitized summaries of your physical clicks/scrolls/typing (window, control name & screenshot coords; never typed text or passwords) back to the model so it understands your intent' },
  }),
  userIdleMs: z.natural().min(300).max(10_000).default(1500).volatile().i18n({
    'zh-CN': { $description: '键盘停止多少毫秒后恢复操作' },
    'en-US': { $description: 'Milliseconds of keyboard quiet before resuming' },
  }),
  nativeHelper: z.boolean().default(true).volatile().i18n({
    'zh-CN': { $description: '截图、显示器与窗口查询、无浮层时的输入改由 DeepSeek Harness 自带的 koffi 在进程内完成（更快，也不受智能应用控制拦截）；关闭则全部交给 C# 辅助程序' },
    'en-US': { $description: 'Take screenshots, display and window queries, and input while no overlay is shown in-process through the koffi that DeepSeek Harness ships (faster, and not blocked by Smart App Control); off sends everything to the C# helper' },
  }),
  uiaPointClick: z.boolean().default(false).volatile().i18n({
    'zh-CN': { $description: '坐标点击先尝试后台 UIA 语义触发（默认关闭：按截图坐标真实点击更可靠，部分 Electron/Qt 应用里 UIA 触发会变慢或无效）' },
    'en-US': { $description: 'Try a background UIA semantic click at the coordinate before the physical click (off by default: physical clicks at screenshot coordinates are more reliable; UIA is slow or a no-op in some Electron/Qt apps)' },
  }),
  restorePointer: z.boolean().default(false).volatile().i18n({
    'zh-CN': { $description: '物理点击完成后立即将真实鼠标还原到原来的位置' },
    'en-US': { $description: 'Restore the physical mouse pointer to its previous position right after a physical click' },
  }),
  protectPasswords: z.boolean().default(true).volatile().i18n({
    'zh-CN': { $description: '密码框硬保护：自动脱敏 UIA/Win32 密码框内容并拒绝向密码框自动输入文本' },
    'en-US': { $description: 'Protect password fields (IsPassword / ES_PASSWORD): mask values and refuse automated typing' },
  }),
  windowChangeGuard: z.boolean().default(true).volatile().i18n({
    'zh-CN': { $description: '窗口位移或被新弹窗遮挡时阻止盲点坐标并提示模型先重新看屏' },
    'en-US': { $description: 'Guard coordinate clicks when the foreground window moved/resized or is occluded since the last screenshot' },
  }),
  workMode: z.union([
    z.const('collab').i18n({ 'zh-CN': { $description: '协作：每一步都让你看得见、能插手；需要你时停下来等你' }, 'en-US': { $description: 'Collaborative: every step is visible and the agent hands steps to you' } }),
    z.const('efficient').i18n({ 'zh-CN': { $description: '效率（默认）：自动挑最快的方式，必要时直接用鼠标键盘' }, 'en-US': { $description: 'Efficient (default): pick the fastest route, using the mouse and keyboard when needed' } }),
    z.const('quiet').i18n({ 'zh-CN': { $description: '静默：优先在后台操作不抢焦点，实在不行才短暂借用鼠标键盘并还原' }, 'en-US': { $description: 'Quiet: act in the background first; borrow the mouse and keyboard briefly only when there is no other way' } }),
    z.const('background').i18n({ 'zh-CN': { $description: '后台：绝不抢焦点；做不到时在 DSH 里请你批准本轮切换到协作' }, 'en-US': { $description: 'Background: never take the foreground; ask in DSH to switch this turn to collaborative when it cannot be done otherwise' } }),
  ]).default('efficient').volatile().i18n({
    'zh-CN': { $description: '工作模式：AI 操作电脑时对你的打扰程度' },
    'en-US': { $description: 'Work mode: how much the agent may use your foreground, mouse and keyboard' },
  }),
  browserLane: z.union([
    z.const('auto').i18n({ 'zh-CN': { $description: '自动：连上浏览器扩展时用你的浏览器，否则用 AI 自己的浏览器' }, 'en-US': { $description: 'Auto: your browser when the extension is connected, else the agent browser' } }),
    z.const('agent').i18n({ 'zh-CN': { $description: 'AI 自己的浏览器（独立资料，屏幕外运行）' }, 'en-US': { $description: 'The agent browser (own profile, off screen)' } }),
    z.const('extension').i18n({ 'zh-CN': { $description: '你的浏览器（需安装扩展，后台标签页，带你的登录状态）' }, 'en-US': { $description: 'Your browser (extension; background tabs with your logins)' } }),
    z.const('off').i18n({ 'zh-CN': { $description: '关闭后台浏览器' }, 'en-US': { $description: 'Off' } }),
  ]).default('auto').volatile().i18n({
    'zh-CN': { $description: '后台网页：AI 在后台标签页里浏览网页，不占用你的屏幕、鼠标和键盘' },
    'en-US': { $description: 'Background web pages: the agent browses in background tabs without your screen, mouse or keyboard' },
  }),
  agentBrowser: z.union([
    z.const('auto').i18n({ 'zh-CN': { $description: '自动（优先 Chrome，其次 Edge）' }, 'en-US': { $description: 'Auto (Chrome, else Edge)' } }),
    z.const('chrome').i18n({ 'zh-CN': { $description: 'Chrome' }, 'en-US': { $description: 'Chrome' } }),
    z.const('edge').i18n({ 'zh-CN': { $description: 'Edge' }, 'en-US': { $description: 'Edge' } }),
  ]).default('auto').volatile().i18n({
    'zh-CN': { $description: 'AI 自己的浏览器用哪个内核' },
    'en-US': { $description: 'Which browser the agent browser runs' },
  }),
  handOff: z.boolean().default(true).volatile().i18n({
    'zh-CN': { $description: '允许 AI 暂停等你在屏幕上操作：圈出密码框等你输入、标出候选项等你点选，你点 ▶ 继续后它再接着做。用远程控制、不在电脑前时关闭：AI 只圈出位置提示，改在对话里问你' },
    'en-US': { $description: 'Let the agent pause and wait for you to act on screen (circle a password field for you to fill, mark options for you to pick) until you press continue. Turn off when you drive DSH remotely and cannot click on this screen: the agent then only points and asks in chat' },
  }),
  cdpEnabled: z.boolean().default(false).volatile().i18n({
    'zh-CN': { $description: '启用可选本机 Chromium CDP 浏览器快车道（仅连接 127.0.0.1 调试端口且严格按当前标签标题匹配，匹配失败自动回退 UIA/OCR）' },
    'en-US': { $description: 'Enable optional local Chromium CDP fast-lane (loopback-only with strict active-tab matching; falls back to UIA/OCR on mismatch)' },
  }),
  cdpPort: z.natural().max(65535).default(0).volatile().i18n({
    'zh-CN': { $description: '可选 Chromium 远程调试端口（0 为默认 9222），仅在启用 CDP 开关或显式设置非 0 端口时生效' },
    'en-US': { $description: 'Optional local Chromium CDP debugging port (0 uses 9222 when CDP is enabled)' },
  }),
  blockedApps: z.array(z.string()).default([]).volatile().i18n({
    'zh-CN': { $description: '禁止操控的应用（名称或 exe，如 “alipay”）。常见密码管理器默认已禁止。' },
    'en-US': { $description: 'Apps that may never be controlled (names or exe). Common password managers are always blocked.' },
  }),
}) as unknown as z<Config>


/** The slice of a host Agent this plugin touches. */
interface AgentLike extends CancellableAgent, AgentLineageLike {
  readonly id?: string
  readonly session: {
    readonly id: string
    readonly header?: { readonly parentSession?: string }
    requestHeader?(): { config?: { provider?: string; model?: string } } | undefined
  }
  readonly options?: { provider?: string; model?: string }
  readonly ctx?: { readonly tools?: { restrict(filter: { readonly deny: readonly string[] }): () => void } }
}

function isAgentLike(value: unknown): value is AgentLike {
  return value !== null && typeof value === 'object'
    && typeof (value as { session?: { id?: unknown } }).session?.id === 'string'
}

interface ExecLike { agent?: AgentLike; signal: AbortSignal; name: string; arguments: unknown }

export function apply(ctx: Context, config: Config = {}): void {
  if (process.platform !== 'win32') {
    ctx.logger.warn('dsh-computer-use only supports Windows; no tools registered.')
    return
  }
  const settings = (): Settings => {
    const resolved = resolveConfig(config)
    const port = ctx.get('webServer')?.port
    if (!resolved.harnessUrl && port) resolved.harnessUrl = `http://127.0.0.1:${port}`
    return resolved
  }
  const log = (message: string): void => ctx.logger.info(message)
  // Commands that koffi can take run in-process (no exe for Smart App Control to refuse); the rest go to the C# helper.
  const helper = new NativeHelper(new HelperClient(message => ctx.logger.warn(message)), message => ctx.logger.warn(message), () => settings().nativeHelper)
  const access = new AccessControl()
  const iconPath = helperAssetPath('deepseek-white.png')
  const overlay = new OverlayController(helper, settings, log, iconPath)
  // Windows of programs started on the background desktop are reached through it (background mode).
  const desktop = new DesktopRouter(helper)
  const elevated = new ElevatedHelperClient(helper, message => ctx.logger.warn(message))
  const backendStats = new BackendStatsStore(join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'computer-use-backend-stats.json'))
  const computer = new Computer(desktop, access, overlay, settings, undefined, elevated, backendStats)
  overlay.onRelease = () => computer.releaseHeld()
  ctx.effect(() => () => {
    backendStats.dispose()
    elevated.dispose()
    void desktop.closeAll().finally(() => overlay.end()).finally(() => helper.dispose())
  }, 'computer-use: helper')

  // Vision support per provider/model route, resolved once.
  const visionCache = new Map<string, Promise<boolean>>()
  const supportsVision = (agent: AgentLike | undefined, signal: AbortSignal): Promise<boolean> => {
    const route = agent?.session.requestHeader?.()?.config ?? agent?.options
    const provider = route?.provider
    const model = route?.model
    const llm = (ctx as unknown as { get(name: string): unknown }).get('llm') as { resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<{ inputModalities?: readonly string[] }> } | undefined
    if (!provider || !model || typeof llm?.resolveModelInfo !== 'function') return Promise.resolve(true)
    const key = `${provider}\u0000${model}`
    let cached = visionCache.get(key)
    if (!cached) {
      cached = llm.resolveModelInfo(provider, model, signal)
        .then(info => info.inputModalities === undefined || info.inputModalities.includes('image'))
        .catch(() => { visionCache.delete(key); return true })
      visionCache.set(key, cached)
    }
    return cached
  }

  const attachments = (): AttachmentStore => ctx.attachments as AttachmentStore

  /** "never" comes from the full-access / auto presets: the user opted out of approval prompts. */
  const approvalPolicy = (agent: { session: unknown }): string | undefined => {
    const approval = (ctx as unknown as { get(name: string): unknown }).get('approval') as { effectivePolicy?(session: unknown): string } | undefined
    try { return approval?.effectivePolicy?.(agent.session) } catch { return undefined }
  }

  // Orphaned screenshots (their session was deleted) are removed shortly after
  // start-up and twice a day; referenced ones are never touched.
  const screenshots = new ScreenshotCache(undefined, undefined, log)
  ctx.effect(() => {
    const sweep = (): void => { void screenshots.clean().catch(error => log(`screenshot cleanup skipped: ${String(error)}`)) }
    const first = setTimeout(sweep, 2 * 60_000)
    const every = setInterval(sweep, 12 * 60 * 60_000)
    first.unref(); every.unref()
    return () => { clearTimeout(first); clearInterval(every); screenshots.dispose() }
  }, 'computer-use: screenshot cleanup')
  const skills = new SkillStore(helperAssetPath('skills'))
  const macros = new MacroStore()
  const hasOfficePlugin = (): boolean => {
    const reg = ctx.tools as unknown as { get?(toolName: string): unknown; list?(): readonly { name: string }[] }
    if (typeof reg.get === 'function') return Boolean(reg.get('office_open') || reg.get('office_edit'))
    if (typeof reg.list === 'function') return reg.list().some(t => t.name === 'office_open' || t.name === 'office_edit')
    return false
  }
  const agentBrowser = new AgentBrowser(() => settings().agentBrowser, log)
  ctx.effect(() => () => { void agentBrowser.stop() }, 'computer-use: agent browser')
  const extensionBridge = new ExtensionBridge(log)
  ctx.effect(() => {
    if (settings().browserLane !== 'off') {
      extensionBridge.start()
      void refreshExtensionInstall().catch(error => log(`browser extension refresh: ${error instanceof Error ? error.message : String(error)}`))
    }
    return () => extensionBridge.dispose()
  }, 'computer-use: browser extension bridge')
  const browser = new BrowserLanes({
    settings: () => settings(),
    agent: agentBrowser,
    extension: extensionBridge,
    log,
    // The agent browser's window may take the foreground when it starts: give it back.
    async keepForeground(work, browserPid) {
      const before = await computer.foreground().catch(() => undefined)
      const result = await work()
      const pid = browserPid()
      for (let i = 0; i < 10 && before && pid; i++) {
        const now = await computer.foreground().catch(() => undefined)
        if (now && now.hwnd !== before.hwnd && (now.pid === pid || now.exe.toLowerCase() === 'chrome.exe' || now.exe.toLowerCase() === 'msedge.exe')) {
          await computer.focus(before).catch(() => undefined)
          break
        }
        await new Promise(resolve => setTimeout(resolve, 150))
      }
      return result
    },
    async focusPid(pid) {
      const win = (await computer.windows().catch(() => [])).find(w => w.pid === pid && !isHostWin(w) && w.width > 200)
      if (win) await computer.focus(win).catch(() => undefined)
    },
  })
  extensionBridge.onConnect(() => { void browser.wire('extension').catch(() => undefined) })
  const tools = createTools({
    computer,
    skills,
    macros,
    hasOfficePlugin,
    browser,
    async saveImage(shot, fileName) {
      const ref = await attachments().saveImage({ data: shot.data, mediaType: 'image/jpeg', name: fileName })
      screenshots.record(String(ref.attachmentId))
      return ref
    },
    async context(raw): Promise<CallContext> {
      const exec = raw as ExecLike
      return {
        session: exec.agent?.session.id ?? 'default',
        agent: exec.agent,
        signal: exec.signal,
        vision: await supportsVision(exec.agent, exec.signal),
        autoApprove: exec.agent !== undefined && approvalPolicy(exec.agent) === 'never',
      }
    },
  })
  for (const tool of tools) ctx.effect(() => ctx.tools.register(tool), `computer-use: tool ${tool.name}`)
  const OWN_TOOLS = new Set(tools.map(tool => tool.name))
  const ownToolNames = [...OWN_TOOLS]
  const diagnostics = new DiagnosticsLog()

  // Record sanitized summary of our own tool calls for diagnostic export.
  ctx.on('tools/execute', async (exec, next) => {
    if (!OWN_TOOLS.has(exec.name)) return next()
    const started = Date.now()
    const action = summarizeToolAction(exec.name, exec.arguments)
    const result = await next()
    diagnostics.record({
      tool: exec.name,
      ...(action ? { action } : {}),
      durationMs: Date.now() - started,
      ok: !result.isError,
      ...(result.isError ? { error: result.error?.message ?? 'tool error' } : {}),
    })
    return result
  })

  // Per-session on/off toggle: hide schemas with tools.restrict({ deny }), block
  // stale history calls with tools.guard(), and skip the system-prompt guide when off.
  const sessionGate = new SessionGate(undefined, log)
  /** Sessions in collaboration mode (/interactive): the prompt asks for on-screen confirmation. */
  const interactiveSessions = new Set<string>()
  const agentsRegistry = (): AgentRegistryLike | undefined => (ctx as unknown as { get(name: string): unknown }).get('agents') as AgentRegistryLike | undefined
  const restricted = new Map<AgentLike, () => void>()
  const isSessionEnabled = (agent: AgentLike): boolean => {
    const s = settings()
    return sessionGate.isEnabled(agent.session.id, {
      defaultEnabled: s.defaultSessionEnabled,
      alwaysOn: s.sessionMode === 'always',
      parentIds: parentSessionChain(agent, agentsRegistry()),
    })
  }
  const syncAgent = (agent: AgentLike): void => {
    const enabled = isSessionEnabled(agent)
    const active = restricted.get(agent)
    if (enabled) {
      if (active) {
        restricted.delete(agent)
        try { active() } catch { /* agent already disposing */ }
      }
      return
    }
    if (active) return
    const restrict = agent.ctx?.tools?.restrict
    if (typeof restrict !== 'function') return
    try {
      const dispose = restrict.call(agent.ctx!.tools, { deny: ownToolNames })
      restricted.set(agent, dispose)
    } catch (error) {
      log(`session toggle restrict skipped for ${agent.session.id}: ${String(error)}`)
    }
  }
  const syncAllAgents = (): void => {
    const list = agentsRegistry()?.list?.()
    if (!list) return
    for (const agent of list) syncAgent(agent as AgentLike)
  }
  const parentIdsFor = (sessionId: string): readonly string[] => {
    const registry = agentsRegistry()
    const agent = registry?.get?.(sessionId)
    return agent ? parentSessionChain(agent, registry) : []
  }

  ctx.effect(() => ctx.tools.guard(exec => {
    if (!OWN_TOOLS.has(exec.name)) return undefined
    const agent = exec.agent as AgentLike | undefined
    if (!agent || isSessionEnabled(agent)) return undefined
    return 'Computer use is disabled for this session. Ask the user to enable the "电脑控制" (Computer use) toggle in the chat composer.'
  }), 'computer-use: session guard')

  ctx.effect(() => {
    syncAllAgents()
    return () => {
      for (const dispose of restricted.values()) {
        try { dispose() } catch { /* already disposed */ }
      }
      restricted.clear()
    }
  }, 'computer-use: session restrictions')

  ctx.on('agent/created', ({ agent }) => {
    syncAgent(agent as unknown as AgentLike)
  })
  ctx.on('agent/pre-step', ({ agent }, next) => {
    syncAgent(agent as unknown as AgentLike)
    // Older screenshots become text placeholders before the next request; their files go soon after.
    const keep = settings().keepScreenshots
    if (keep > 0) {
      const offloaded = offloadOldScreenshots((agent as unknown as { session?: RetentionSession }).session, keep, log)
      if (offloaded.length > 0) screenshots.cleanSoon()
    }
    return next()
  })
  ctx.on('loader/volatile-update' as never, (() => syncAllAgents()) as never)

  // request_access goes through DSH's own approval prompt.
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== 'request_access') return next()
    const agent = exec.agent as AgentLike | undefined
    const args = (exec.arguments ?? {}) as { foreground?: unknown; reason?: unknown }
    if (args.foreground === true && settings().workMode === 'background') {
      const approval = (ctx as unknown as { get(name: string): unknown }).get('approval') as { effectivePolicy?(session: unknown): string } | undefined
      if (agent && approval?.effectivePolicy?.(agent.session) === 'never') return next()
      const why = String(args.reason ?? '').slice(0, 200)
      return {
        kind: 'ask',
        reason: 'Use the mouse, keyboard and foreground window for the rest of this turn (background mode could not do the step)',
        displayReason: {
          en: `Background mode could not finish this step. Let DeepSeek use your mouse and keyboard for the rest of this turn (collaborative mode)?${why ? ` (${why})` : ''}`,
          'zh-CN': `后台模式完成不了这一步。允许 DeepSeek 本轮借用你的鼠标键盘（切换到协作模式）？${why ? `（${why}）` : ''}`,
        },
      }
    }
    if (settings().accessMode !== 'per-app') return next()
    const apps = ((exec.arguments as { apps?: unknown } | undefined)?.apps ?? []) as unknown[]
    const names = apps.map(String).filter(app => app.trim() !== '' && !normalizeApp(app).includes('deepseek harness'))
    const session = agent?.session.id ?? 'default'
    const missing = access.missing(session, names)
    if (missing.length === 0) return next()
    const approval = (ctx as unknown as { get(name: string): unknown }).get('approval') as { effectivePolicy?(session: unknown): string } | undefined
    // "never" comes from the full-access / auto presets: the user opted out of
    // prompts, so grant without asking (the host window and blocked apps stay off-limits).
    if (agent && approval?.effectivePolicy?.(agent.session) === 'never') return next()
    const reason = String((exec.arguments as { reason?: unknown } | undefined)?.reason ?? '').slice(0, 200)
    return {
      kind: 'ask',
      reason: `Control these apps with mouse and keyboard: ${missing.join(', ')}`,
      displayReason: {
        en: `Let DeepSeek control ${missing.join(', ')} on this computer for this session?${reason ? ` (${reason})` : ''}`,
        'zh-CN': `允许 DeepSeek 在本次会话中操控：${missing.join('、')}？${reason ? `（${reason}）` : ''}`,
      },
    }
  })

  // Quick steps: a request that continues computer use runs at the model's lowest reasoning effort.
  ctx.inject(['llm'], (llmCtx: Context) => {
    const lowest = new Map<string, Promise<string | undefined>>()
    const lowestFor = (provider: string, model: string): Promise<string | undefined> => {
      const key = `${provider}\u0000${model}`
      let cached = lowest.get(key)
      if (!cached) {
        const llm = llmCtx.llm as unknown as { resolveModelInfo?(provider: string, model: string): Promise<{ reasoning?: { efforts?: readonly { id: string }[] } }> }
        cached = typeof llm.resolveModelInfo === 'function'
          ? llm.resolveModelInfo(provider, model).then(info => lowestEffort(info.reasoning?.efforts)).catch(() => { lowest.delete(key); return undefined })
          : Promise.resolve(undefined)
        lowest.set(key, cached)
      }
      return cached
    }
    type StreamOptions = { provider?: string; model?: string; reasoningEffort?: string; messages?: readonly unknown[] }
    const lowered = new WeakSet<object>()
    llmCtx.effect(() => llmCtx.on('llm/stream' as never, ((options: StreamOptions, next: () => AsyncIterable<unknown>) => {
      if (!settings().quickSteps || !options.provider || !options.model || !Array.isArray(options.messages) || !isOperating(options.messages, OWN_TOOLS)) return next()
      if (lowered.has(options)) return next()
      const { provider, model } = options
      // The request is frozen, so the lower effort goes out as a copy of it, sent through the
      // same llm service (the copy is remembered so that this listener lets it pass).
      return (async function* () {
        const effort = await lowestFor(provider, model)
        if (effort === undefined || options.reasoningEffort === effort) { yield* next(); return }
        const copy = Object.freeze({ ...options, reasoningEffort: effort })
        lowered.add(copy)
        const llm = llmCtx.llm as unknown as { stream(options: StreamOptions): AsyncIterable<unknown> }
        yield* retryMalformed(() => llm.stream(copy))
      })()
    }) as never, { global: true } as never), 'computer-use: quick steps')
  })

  // Keep reasoning in the card and show reply text in the main conversation.
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    overlay.stream(agent, frame as unknown as StreamFrame)
  })
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!OWN_TOOLS.has(exec.name)) {
      const args = (exec.arguments ?? {}) as Record<string, unknown>
      const detail = [args.command, args.description, args.query, args.path, args.url].find(value => typeof value === 'string') as string | undefined
      overlay.toolStarted(exec.agent, exec.name, (detail ?? '').split('\n')[0]!.slice(0, 120))
      return next()
    }
    try {
      return await next()
    } finally {
      overlay.awaitingModel(exec.agent)
    }
  })

  // An instruction typed into the progress card steers the running agent, like typing in DeepSeek Harness.
  overlay.onMessage = (agent, text) => {
    const steer = (agent as unknown as { steer?: (message: unknown) => void }).steer
    if (typeof steer !== 'function') { log('progress card: this agent cannot take steering'); return }
    steer.call(agent, Object.freeze({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }))
  }

  // Marks the user drew on the screen: a screenshot with them painted in, plus their note, steer the agent.
  overlay.onSketch = (agent, sketch) => {
    const steer = (agent as unknown as { steer?: (message: unknown) => void }).steer
    if (typeof steer !== 'function') { log('sketch: this agent cannot take steering'); return }
    return (async () => {
      const vision = await supportsVision(agent as AgentLike, new AbortController().signal).catch(() => true)
      if ((sketch.noGo ?? []).length > 0) await computer.bindNoGo().catch(error => log(`no-go: ${String(error)}`))
      const content = await sketchContent({
        sketchView: (strokes, noGo) => computer.sketchView(strokes, noGo),
        saveImage: async shot => {
          const ref = await attachments().saveImage({ data: shot.data, mediaType: 'image/jpeg', name: 'sketch.jpg' })
          screenshots.record(String(ref.attachmentId))
          return ref
        },
        log,
      }, sketch, vision)
      steer.call(agent, Object.freeze({ id: randomUUID(), role: 'user', content, source: { kind: 'user' } }))
    })().catch(error => log(`sketch: ${String(error)}`))
  }

  overlay.onDemo = (agent, actions) => {
    const steer = (agent as unknown as { steer?: (message: unknown) => void }).steer
    if (typeof steer !== 'function') { log('demo: this agent cannot take steering'); return }
    return (async () => {
      const vision = await supportsVision(agent as AgentLike, new AbortController().signal).catch(() => true)
      const lines = await computer.userActionLines(actions)
      let image: unknown
      let size: { width: number; height: number } | undefined
      if (vision) {
        try {
          const shot = await computer.screenshot()
          size = { width: shot.width, height: shot.height }
          const ref = await attachments().saveImage({ data: shot.data, mediaType: 'image/jpeg', name: 'demo.jpg' })
          screenshots.record(String(ref.attachmentId))
          image = ref
        } catch (error) {
          log(`demo: screenshot failed, sending the steps only: ${String(error)}`)
        }
      }
      const content: unknown[] = [{ type: 'text', text: demoMessage(lines, image !== undefined, size) }]
      if (image !== undefined) content.push({ type: 'image', attachment: image })
      steer.call(agent, Object.freeze({ id: randomUUID(), role: 'user', content, source: { kind: 'user' } }))
    })().catch(error => log(`demo: ${String(error)}`))
  }

  // Hide the overlay when the controlling agent stops running.
  ctx.on('agent/status', ({ agent, status }) => {
    const target = agent as unknown as AgentLike
    if (status === 'running') {
      const holder = computer.lease.current()
      if (!holder || holder.session === target.session.id) computer.resetLook()
    }
    if (status === 'idle') {
      computer.endTurn(target.session.id)
      overlay.forgetResume(agent)
      overlay.clearControlStopped(agent)
      computer.lease.release(target.session.id)
    }
    if (status === 'idle' && computer.clipboardAgent === (agent as unknown)) {
      computer.clipboardAgent = undefined
      void helper.call('clipboard_restore').catch(() => {})
    }
    if (status === 'idle' && overlay.controller === (agent as unknown)) void overlay.end(agent as unknown as CancellableAgent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    const target = agent as unknown as AgentLike
    const dispose = restricted.get(target)
    if (dispose) {
      restricted.delete(target)
      try { dispose() } catch { /* already disposed */ }
    }
    overlay.forgetResume(agent)
    overlay.clearControlStopped(agent)
    computer.lease.release(target.session.id)
    computer.uiDiff.clearSession(target.session.id)
    access.forget(target.session.id)
    if (overlay.controller === (agent as unknown)) void overlay.end()
  })

  // Settings page bridge (status + overlay preview); optional so headless hosts still load.
  ctx.inject(['webServer'], (webCtx: Context) => {
    const route = (path: string, handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>): void => {
      // Never let a throw reach the host server: it answers a bare, body-less 400.
      const safe = async (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<void> => {
        try {
          await handler(req, res)
        } catch (error) {
          if (res.headersSent) { res.destroy(); return }
          res.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
        }
      }
      webCtx.effect(() => webCtx.webServer.register({ kind: 'exact', path, handler: safe }), `computer-use: ${path}`)
    }
    route(STATUS_ROUTE, statusRoute(helper, settings, overlay, PLUGIN_VERSION))
    route(PREVIEW_ROUTE, previewRoute(helper, settings, overlay, iconPath))
    route(SCREENSHOTS_ROUTE, screenshotsRoute(screenshots))
    route(SCREENSHOTS_CLEAN_ROUTE, screenshotsCleanRoute(screenshots))
    route(SKILLS_ROUTE, skillsRoute(skills))
    route(SESSION_ROUTE, sessionRoute(sessionGate, settings, parentIdsFor, syncAllAgents))
    route(DIAGNOSTICS_ROUTE, diagnosticsRoute(helper, settings, diagnostics, PLUGIN_VERSION, () => computer.timingSummary(), () => computer.backendStats.summary()))
    route(UPDATE_ROUTE, updateRoute(PLUGIN_VERSION))
    route(WINDOWS_ROUTE, windowsRoute(helper))
    route(EXTENSION_ROUTE, extensionRoute(extensionBridge, () => settings().agentBrowser))
  })

  // Optional `/cu` slash command for toggling computer use in the current session via keyboard / CLI.
  ctx.inject(['commands'] as never, (cmdCtx: Context) => {
    interface CommandsServiceLike {
      register(command: {
        name: string
        description: string
        handler: (invocation: { rawInput: string; agent?: AgentLike & { session?: { id?: string; header?: { id?: string } } } }) => { kind: 'success' | 'error'; text: string }
      }): () => void
    }
    const commands = (cmdCtx as unknown as { commands?: CommandsServiceLike }).commands
    if (typeof commands?.register !== 'function') return
    cmdCtx.effect(() => commands.register({
      name: 'cu',
      description: '控制当前会话的电脑操控：/cu [on|off|toggle|status|reset|stop|revoke <应用>]',
      handler: invocation => {
        const agent = invocation.agent
        const sessionId = agent?.session?.id ?? agent?.session?.header?.id
        const action = parseCuCommand(invocation.rawInput ?? '')
        if (action === 'invalid') {
          return { kind: 'error', text: '用法：/cu [on | off | toggle | status | reset | stop | revoke <应用或all>]' }
        }
        if (action === 'stop') {
          const active = overlay.controller
          if (active) {
            try { active.cancel({ kind: 'user' }) } catch { /* ignore */ }
            void overlay.end(active).catch(() => {})
            return { kind: 'success', text: '已立即中断当前电脑操控并恢复窗口。' }
          }
          void overlay.end().catch(() => {})
          return { kind: 'success', text: '当前没有正在执行的电脑操控任务。' }
        }
        if (!sessionId) return { kind: 'error', text: '无法识别当前会话 ID。' }
        if (action === 'revoke') {
          const target = parseCuRevokeTarget(invocation.rawInput ?? '')
          const removed = access.revoke(sessionId, target || 'all')
          if (removed.length === 0) {
            return { kind: 'success', text: target ? `本会话未找到与「${target}」匹配的应用授权。` : '本会话当前没有任何已授权的应用。' }
          }
          return { kind: 'success', text: `已撤销本会话的应用授权：${removed.join('、')}。` }
        }
        const parents = parentIdsFor(sessionId)
        const s = settings()
        const alwaysOn = s.sessionMode === 'always'
        if (action === 'status') {
          if (alwaysOn) {
            return { kind: 'success', text: '电脑控制当前状态：总是开启（在设置页已设为「总是开启」，所有会话均自动启用且隐藏输入框开关）。' }
          }
          const st = sessionGate.status(sessionId, { defaultEnabled: s.defaultSessionEnabled, alwaysOn: false, parentIds: parents })
          const source = st.explicit ? '本会话已单独设置' : st.inherited ? '继承自父会话' : '沿用默认设置'
          return { kind: 'success', text: `电脑控制当前状态：${st.enabled ? '已开启' : '已关闭'}（${source}）。使用 /cu on 或 /cu off 切换。` }
        }
        if (alwaysOn) {
          return { kind: 'success', text: '当前在设置页已设为「总是开启」，所有会话均保持开启。如需按会话开关，请在「设置 → 电脑控制 → 会话启用方式」里切换为按会话模式。' }
        }
        if (action === 'reset') {
          sessionGate.clear(sessionId)
          syncAllAgents()
          const st = sessionGate.status(sessionId, { defaultEnabled: s.defaultSessionEnabled, alwaysOn: false, parentIds: parents })
          return { kind: 'success', text: `已恢复当前会话的默认状态：${st.enabled ? '已开启' : '已关闭'}。` }
        }
        const current = sessionGate.isEnabled(sessionId, { defaultEnabled: s.defaultSessionEnabled, alwaysOn: false, parentIds: parents })
        const nextEnabled = action === 'toggle' ? !current : action === 'on'
        sessionGate.set(sessionId, nextEnabled)
        syncAllAgents()
        return { kind: 'success', text: `当前会话已${nextEnabled ? '开启' : '关闭'}电脑控制（立即生效，子代理将自动继承）。` }
      },
    }), 'computer-use: /cu command')
    cmdCtx.effect(() => commands.register({
      name: 'interactive',
      description: '协作模式：AI 拿不准时在屏幕上圈出候选让你点选，你也可以圈画、划禁区或示范：/interactive [on|off|status]',
      handler: invocation => {
        const agent = invocation.agent
        const sessionId = agent?.session?.id ?? agent?.session?.header?.id
        const action = parseInteractiveCommand(invocation.rawInput ?? '')
        if (action === 'invalid') return { kind: 'error', text: '用法：/interactive [on | off | status]' }
        if (!sessionId) return { kind: 'error', text: '无法识别当前会话 ID。' }
        if (action === 'status') {
          return { kind: 'success', text: `协作模式：${interactiveSessions.has(sessionId) ? '已开启' : '未开启'}。` }
        }
        if (action === 'off') {
          interactiveSessions.delete(sessionId)
          return { kind: 'success', text: '已关闭协作模式（电脑控制保持原状，可用 /cu off 关闭）。' }
        }
        interactiveSessions.add(sessionId)
        if (settings().sessionMode !== 'always') {
          sessionGate.set(sessionId, true)
          syncAllAgents()
        }
        const remote = settings().handOff === false ? '\n注意：设置里关闭了「需要你动手时暂停等待」，AI 会改为在聊天里问你。' : ''
        return { kind: 'success', text: `已开启协作模式，本会话的电脑控制也已打开：\n- AI 拿不准选哪个时，会在屏幕上圈出候选，你点一个就行；\n- 不可撤销的步骤会先圈出来等你确认；\n- 你随时可以在进度条上圈画、用「禁区笔」划出不许碰的区域，或在 ⋯ 里选「示范给 AI 看」。${remote}` }
      },
    }), 'computer-use: /interactive command')
  })

  ctx.inject(['systemPrompt'], (promptCtx: Context) => {
    promptCtx.effect(() => promptCtx.systemPrompt.section({
      name: 'computer-use:guide',
      order: 72,
      text: (assembleCtx: unknown) => {
        const c = assembleCtx as { agent?: unknown; scope?: unknown } | undefined
        const agent = isAgentLike(c?.agent) ? c.agent : isAgentLike(c?.scope) ? c.scope : undefined
        const s = settings()
        if (agent) {
          if (!isSessionEnabled(agent)) return ''
        } else if (!s.defaultSessionEnabled) {
          return ''
        }
        const sessionId = agent ? (agent as { session?: { id?: string } }).session?.id : undefined
        return promptText(s.accessMode, { hasOfficePlugin: hasOfficePlugin(), handOff: s.handOff !== false, interactive: sessionId !== undefined && interactiveSessions.has(sessionId), workMode: s.workMode, browser: s.browserLane !== 'off' })
      },
    }), 'computer-use: prompt')
  })

}
