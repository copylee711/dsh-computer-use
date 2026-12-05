/**
 * Model-facing tools. Kept few and terse on purpose: every schema is sent with
 * every request, and the old plugin's ~20 verbose tools cost a lot of tokens.
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { defineTool, type ToolCallView } from '@deepseek-ai/dsh-tools'
import { appMatches, isCommandInterpreter, isHostWindow, isTransientShell, normalizeApp } from './access.js'
import { isBrowser, isHarnessAddress, readBrowserTab } from './browser-host.js'
import { readCdpElements, readCdpText } from './cdp.js'
import { renderMacroActions, type MacroStore } from './macros.js'
import { SKILL_MAX_CHARS, type SkillStore } from './skills.js'
import type { UiElement } from './target.js'
import type { ScreenshotDetail } from './coords.js'
import { ACTIONS, Computer, UNCHANGED_TEXT, ocrLabelBoxes, type ActionInput, type CallContext, type Shot, type WindowInfo } from './computer.js'
import { CONTROL_STOPPED_MESSAGE } from './overlay.js'
import { pickResult } from './collab.js'
import { describeSnapshot, type BrowserLanes, type LaneKind, type Tab, type WaitProbe } from './browser/lane.js'

type ToolDefinition = ReturnType<typeof defineTool>

export interface ToolHost {
  computer: Computer
  /** Persist an image so the model can see it. */
  saveImage(shot: Shot, name: string): Promise<ImageAttachmentRef>
  /** Build the per-call context (session, agent, vision support). */
  context(exec: unknown): Promise<CallContext>
  /** Per-app notes the agent keeps (optional: tests run without). */
  skills?: SkillStore
  /** Saved replayable action macros (optional: tests run without). */
  macros?: MacroStore
  /** True when the sibling `@copylee/dsh-office` COM plugin is active in DSH. */
  hasOfficePlugin?: () => boolean
  /** Background web tabs (agent browser / browser extension); optional: tests run without. */
  browser?: BrowserLanes
}

// ----------------------------------------------------------------- output

function attachmentSchema() {
  return {
    type: 'object', additionalProperties: false, properties: {
      attachmentId: { type: 'string', required: true }, mediaType: { type: 'string', required: true }, bytes: { type: 'integer', required: true }, width: { type: 'integer', required: true }, height: { type: 'integer', required: true }, name: { type: 'string' },
      originalDimensions: { type: 'object', additionalProperties: false, properties: { width: { type: 'integer', required: true }, height: { type: 'integer', required: true } } },
    },
  } as const
}

interface Value { text: string; image?: AttachmentJson }
interface AttachmentJson { attachmentId: string; mediaType: string; bytes: number; width: number; height: number; name?: string; originalDimensions?: { width: number; height: number } }

/** windows list notes about the layout before the task. */
const ORIGIN: Record<string, string> = {
  opened: ' | opened during this task',
  minimized: ' | was minimized before this task',
  tray: ' | was in the system tray before this task',
}

const output = {
  schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true }, image: attachmentSchema() } },
  render: (_args: unknown, value: Value) => value.image === undefined
    ? [{ type: 'text' as const, text: value.text }]
    : [{ type: 'text' as const, text: value.text }, { type: 'image' as const, attachment: value.image as unknown as ImageAttachmentRef }],
} as const

function toJson(ref: ImageAttachmentRef): AttachmentJson {
  return {
    attachmentId: String(ref.attachmentId),
    mediaType: ref.mediaType,
    bytes: ref.bytes,
    width: ref.width,
    height: ref.height,
    ...(ref.name === undefined ? {} : { name: ref.name }),
    ...(ref.originalDimensions === undefined ? {} : { originalDimensions: { width: ref.originalDimensions.width, height: ref.originalDimensions.height } }),
  }
}

/** A mouse action aimed by coordinate (not by target): only valid on the screen the model last saw. */
export function usesScreenCoordinates(input: ActionInput): boolean {
  if (input.target !== undefined && input.target !== '') return false
  const mouse = input.action === 'left_click' || input.action === 'right_click' || input.action === 'middle_click'
    || input.action === 'double_click' || input.action === 'triple_click' || input.action === 'mouse_move'
    || input.action === 'left_click_drag' || input.action === 'scroll' || input.action === 'left_mouse_down'
  return mouse && Array.isArray(input.coordinate)
}

/** How the foreground changed in a way that invalidates planned coordinates, or undefined. */
export function screenChange(before: WindowInfo | undefined, after: WindowInfo | undefined): string | undefined {
  if (!before || !after) return undefined
  if (after.hwnd !== before.hwnd) return `the foreground switched to ${after.exe} ("${after.title.slice(0, 50)}") — a new window or dialog`
  // A browser whose title changed has navigated: the page under the coordinates is a different one.
  if (isBrowser(after) && after.title !== before.title) return `${after.exe} navigated to "${after.title.slice(0, 50)}"`
  return undefined
}

/** Observation budget for element lists: every row stays short, and the list stops at a size the model can afford. */
export const OBSERVATION_MAX_CHARS = 12_000
const OBSERVATION_MAX_LINE = 300

export function capObservation(text: string, maxChars = OBSERVATION_MAX_CHARS, maxLine = OBSERVATION_MAX_LINE): string {
  const lines = text.split('\n').map(line => line.length > maxLine ? `${line.slice(0, maxLine - 1)}…` : line)
  const out: string[] = []
  let used = 0
  for (const [index, line] of lines.entries()) {
    if (index > 0 && used + line.length + 1 > maxChars) {
      out.push(`… ${lines.length - index} more lines omitted (output capped at ${Math.round(maxChars / 1000)}k characters). Narrow it with query, role, hwnd or max.`)
      break
    }
    out.push(line)
    used += line.length + 1
  }
  return out.join('\n')
}

const SAME_SCREEN_TEXT = 'The screen looks the same as in your previous screenshot.'

/**
 * Whether the step should have changed the screen, so an unchanged one means it
 * likely missed. Picking a field in the background (a window that is not active
 * draws no caret or focus ring) and a wait that found its condition change nothing.
 */
function changeExpected(text: string): boolean {
  return !/type now goes into it|^Text ".*" is (there|gone)|^Waited|^Window ".*" (is there|appeared|is gone)/m.test(text)
}

async function withShot(host: ToolHost, text: string, shot: Shot | 'unchanged' | undefined, call: CallContext, view: 'full' | 'zoom' = 'full'): Promise<Value> {
  if (shot === undefined) return { text }
  if (shot === 'unchanged') return { text: `${text}
${changeExpected(text) ? UNCHANGED_TEXT : SAME_SCREEN_TEXT}` }
  if (!call.vision) return { text: `${text}\n(The current model cannot view images; use ui_elements to read the screen.)` }
  const ref = await host.saveImage(shot, 'screenshot.jpg')
  if (view === 'zoom') return { text, image: toJson(ref) }
  return { text: `${text}\nScreenshot ${shot.width}x${shot.height} attached; use its pixel coordinates for the next actions.`, image: toJson(ref) }
}

function card(title: string): ToolCallView {
  return { card: 'generic', title, kind: 'other' }
}

// ------------------------------------------------------------- parameters

const coordinate = { type: 'array', items: { type: 'number' }, description: '[x, y] in pixels of the latest screenshot.' } as const

/** Reads what a window says through UI Automation (falling back to CDP when enabled, then Windows OCR). */
async function windowText(computer: Computer, call: CallContext, hwnd: number | undefined, tail: number | undefined): Promise<string> {
  const maxTail = Math.min(20_000, Math.max(200, Math.round(tail ?? 4000)))
  const targetWin = hwnd === undefined
    ? await computer.foreground().catch(() => undefined)
    : (await computer.windows().catch(() => [])).find(w => w.hwnd === hwnd)
  if (targetWin) computer.assertReadable(call, targetWin, 'read text from')
  const h = await computer.helperFor(call, targetWin, 'read text from', false)
  const result = await h.call<WindowInfo & { text: string; length: number; truncated: boolean; source: string }>('text', {
    ...(hwnd === undefined ? {} : { hwnd }), tail: maxTail,
  }, 20_000)
  if (result.exe) computer.assertReadable(call, result, 'read text from')
  const head = `${result.exe} — "${String(result.title ?? '').slice(0, 80)}"`
  // Only the window's own title (an Electron/Chromium page whose tree is not exposed) is no text either.
  const onlyTitle = (result.text ?? '').trim() === String(result.title ?? '').trim()
  if (!result.text || result.source === 'none' || onlyTitle) {
    const s = computer.settings()
    if (isBrowser(result) && (s.cdpEnabled || s.cdpPort > 0)) {
      const cdp = await readCdpText({
        ...(s.cdpPort > 0 ? { ports: [s.cdpPort] } : {}),
        titleHint: result.title,
        ...(s.harnessUrl ? { harnessUrl: s.harnessUrl } : {}),
        tail: maxTail,
      }).catch(() => undefined)
      if (cdp && cdp.text.trim() !== '') {
        return `${head}: ${cdp.text.length} characters (CDP fast-lane port ${cdp.port}).\n${cdp.text}`
      }
    }
    const ocr = await computer.ocr(hwnd).catch(() => undefined)
    if (ocr && ocr.text && ocr.text.trim() !== '') {
      const sliced = ocr.text.length > maxTail ? ocr.text.slice(-maxTail) : ocr.text
      const part = ocr.text.length > maxTail ? `last ${sliced.length} of ${ocr.text.length} characters` : `${ocr.text.length} characters`
      return `${head}: ${part} (Windows OCR, ${ocr.language || 'auto'}).\n${sliced}`
    }
    return `${head}: this window exposes no readable text; use a screenshot.`
  }
  const part = result.truncated ? `last ${result.text.length} of ${result.length} characters` : `${result.length} characters`
  return `${head}: ${part}${result.source === 'labels' ? ' (visible labels, top to bottom)' : ''}.\n${result.text}`
}

const actionProperties = {
  action: { type: 'string', enum: [...ACTIONS], required: true, description: 'What to do.' },
  coordinate,
  start_coordinate: { ...coordinate, description: 'Drag start [x, y] (left_click_drag).' },
  text: { type: 'string', description: 'type: text to enter. key/hold_key: xdotool-style keys, e.g. "ctrl+s", "Return", "alt+Tab", "ctrl+a Delete". Clicks: optional modifier keys like "ctrl".' },
  modifiers: { type: 'string', description: 'Modifier keys held during a click or scroll, e.g. "shift" or "ctrl+shift".' },
  scroll_direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
  scroll_amount: { type: 'integer', description: 'Wheel notches (default 3).' },
  duration: { type: 'number', description: 'Seconds for wait / hold_key (with until: the timeout, default 10).' },
  target: { type: 'string', description: 'Instead of coordinate: the visible name of a control in the foreground window or its open menu, e.g. "保存" or "按钮:保存", or a Set-of-Marks badge like "#12" from ui_elements({ marks: true }). Works for controls that were not in your last screenshot; waits up to 3 s for it. With type: clicks the field first.' },
  label: { type: 'string', description: 'Click: the text/name of what you aim at ("输出PDF"); an off point moves onto it.' },
  operation: { type: 'string', enum: ['invoke', 'focus', 'set_checked', 'expand', 'collapse', 'select', 'set_value'], description: 'ui_action: idempotent native UIA Control Pattern operation to run on target.' },
  checked: { type: 'boolean', description: 'ui_action (set_checked): desired checked state (true = checked, false = unchecked).' },
  value: { type: 'string', description: 'ui_action (set_value): text value to set directly via UIA ValuePattern.' },
  until: { type: 'string', description: 'wait: observe "window:<title or exe part>", "target:<control name>", or "text:<window text>" instead of waiting a fixed time.' },
  gone: { type: 'boolean', description: 'wait until: wait for it to disappear instead (never a label that is always on the page). Ends early once the screen is still for 6s.' },
  region: { type: 'array', items: { type: 'number' }, description: 'zoom: [x1, y1, x2, y2] in screenshot pixels.' },
  force: { type: 'boolean', description: 'screenshot / zoom: capture and return a fresh image even when the pixels look identical to your previous view.' },
  detail: { type: 'string', enum: ['high', 'low'], description: 'Screenshot detail: "high" uses full configured resolution; "low" uses a smaller, cheaper image for quick visual confirmation.' },
  replace: { type: 'boolean', description: 'type: select all (Ctrl+A) before entering replacement text.' },
  feedback: { type: 'string', enum: ['auto', 'state', 'diff', 'screenshot', 'none'], description: 'After the action: auto (default; no screenshot after a verified ui_action), state/none (no screenshot), diff (UIA delta), screenshot (always).' },
} as const

const BATCH_ACTIONS = ACTIONS.filter(action => action !== 'screenshot')

// ------------------------------------------------------------------ tools

export function createTools(host: ToolHost): ToolDefinition[] {
  const { computer } = host
  const tools: ToolDefinition[] = []

  tools.push(defineTool({
    name: 'computer',
    description: 'Control the Windows desktop with the mouse and keyboard, like a person. Coordinates are pixels of the latest screenshot (the plugin handles DPI and scaling). Clicks, typing, keys, scrolls and wait return a fresh screenshot automatically (taken once the screen settles), so do not call screenshot again right after. Prefer keyboard shortcuts when they are reliable. zoom shows a region at full resolution for small text.',
    parameters: actionProperties,
    output,
    timeoutMs: 30 * 60_000, // a user pause (Esc) holds the call
    async execute(args, exec): Promise<Value> {
      const call = await host.context(exec)
      const input = args as ActionInput
      return computer.lease.withLease(call.session, call.signal, async () => {
        try {
          const outcome = await computer.run(input, call)
          if (outcome.image) return withShot(host, outcome.text, outcome.image, call, input.action === 'zoom' && !outcome.skipped ? 'zoom' : 'full')
          if (input.action === 'screenshot' || input.action === 'zoom') return { text: outcome.text }
          const fb = input.feedback ?? 'auto'
          if (fb === 'none' || fb === 'state') {
            return { text: outcome.text }
          }
          if (fb === 'auto' && input.action === 'ui_action' && outcome.verified === true) {
            return { text: `${outcome.text} (verified via UIA; skipped screenshot)` }
          }
          if (fb === 'diff') {
            const uiRes = await computer.helper.call<WindowInfo & { elements: UiElement[] }>('ui', { includeText: false, popups: true, maxNodes: 120 }, 10_000).catch(() => undefined)
            if (uiRes && typeof uiRes.hwnd === 'number' && Array.isArray(uiRes.elements)) {
              const delta = computer.uiDiff.diff({ sessionId: call.session, hwnd: uiRes.hwnd, pid: uiRes.pid, queryProfile: '0:120' }, String(uiRes.title ?? ''), uiRes.elements)
              const summary = delta.isBaseline
                ? `${uiRes.elements.length} UI elements`
                : delta.added.length === 0 && delta.changed.length === 0 && delta.removed.length === 0
                  ? 'UI tree unchanged'
                  : `+${delta.added.length} added, ~${delta.changed.length} changed, -${delta.removed.length} removed`
              return { text: `${outcome.text} [${uiRes.exe}: ${summary}]` }
            }
            return { text: outcome.text }
          }
          const shot = await computer.after([input], call, input.detail, fb === 'screenshot')
          const text = shot === undefined && input.action !== 'wait' && input.action !== 'cursor_position'
            ? `${outcome.text} ${await computer.describeForeground()}`
            : outcome.text
          return withShot(host, text, shot, call)
        } catch (error) {
          if (call.signal.aborted) await computer.releaseHeld()
          throw error
        }
      })
    },
    presentCall: args => card(`电脑操作 · ${Computer.statusOf(args as ActionInput)}`),
  }))

  tools.push(defineTool({
    name: 'computer_batch',
    description: 'Run several computer actions in order in one call (or replay a saved macro by name), then get one screenshot (taken once the screen settles, so do not end with a wait). Stops at the first failing action, or before a coordinate action once another window or dialog takes the foreground or the browser navigates, and shows you the screen. The screen is not shown to you between actions, so for steps whose target only appears along the way (a menu item, a dialog button) use target instead of coordinate, and wait with until for a window or control to appear. Example: [key "ctrl+s", wait until "window:另存为", type target "文件名" text "C:\\a.txt", left_click target "保存"].',
    parameters: {
      actions: {
        type: 'array', description: 'Ordered actions, same fields as the computer tool (required unless macro is given). zoom is allowed only as the last action.',
        items: { type: 'object', additionalProperties: false, properties: { ...actionProperties, action: { ...actionProperties.action, enum: BATCH_ACTIONS } } },
      },
      macro: { type: 'string', description: 'Name of a saved action macro (created via app_skill save_macro) to replay instead of passing actions.' },
      params: { type: 'object', additionalProperties: true, properties: {}, description: 'Parameter values for {{placeholder}} variables when replaying a macro.' },
      finish: { type: 'string', enum: ['screenshot', 'text', 'none'], description: 'What to return after the actions: screenshot (default), text (what the foreground window says, read as text: cheaper and exact when you only need the words), or none.' },
      detail: { type: 'string', enum: ['high', 'low'], description: 'Detail for the final screenshot when finish is "screenshot": "low" uses a smaller, cheaper image for quick confirmation.' },
    },
    output,
    timeoutMs: 30 * 60_000,
    async execute(args, exec): Promise<Value> {
      const call = await host.context(exec)
      const rawArgs = args as { actions?: ActionInput[]; macro?: string; params?: Record<string, string | number | boolean>; finish?: string; detail?: ScreenshotDetail }
      let actions = rawArgs.actions
      if (typeof rawArgs.macro === 'string' && rawArgs.macro.trim() !== '') {
        if (!host.macros) throw new Error('Macro store is not available.')
        const saved = host.macros.get(rawArgs.macro)
        if (!saved) throw new Error(`No saved macro named "${rawArgs.macro}". Use app_skill list_macros to see available macros.`)
        actions = renderMacroActions(saved.actions, rawArgs.params ?? {})
      }
      const finish = rawArgs.finish ?? 'screenshot'
      const detail = rawArgs.detail
      if (!Array.isArray(actions) || actions.length === 0) throw new Error('actions must be a non-empty array (or pass a saved macro name).')
      if (actions.length > 30) throw new Error('At most 30 actions per batch.')
      return computer.lease.withLease(call.session, call.signal, async () => {
      let zoomed: Shot | 'unchanged' | undefined
      let skippedImage: Shot | 'unchanged' | undefined
      let endedWithZoom = false
      const lines: string[] = []
      let failure: string | undefined
      // The coordinates in a batch were read off the screen the model saw before it.
      const startWindow = await computer.foreground().catch(() => undefined)
      for (const [index, input] of actions.entries()) {
        if (input.action === 'screenshot' || (input.action === 'zoom' && index !== actions.length - 1)) {
          failure = `#${index + 1} ${input.action}: ${input.action === 'zoom' ? 'only allowed as the last action of a batch' : 'not allowed in a batch'}.`
          break
        }
        if (index > 0 && usesScreenCoordinates(input)) {
          const change = screenChange(startWindow, await computer.foreground().catch(() => undefined))
          if (change) {
            failure = `#${index + 1} ${input.action} not run: ${change} since the batch started, so its coordinates may point at the wrong thing.`
            break
          }
        }
        try {
          const stepStart = Date.now()
          // The zoom is of what the earlier actions left on screen, once it has settled.
          if (input.action === 'zoom' && index > 0) await computer.settle(call.signal)
          const outcome = await computer.run(input, call)
          if (input.action === 'zoom') { endedWithZoom = true; zoomed = outcome.image }
          if (outcome.skipped) { skippedImage = outcome.image; failure = `#${index + 1} ${input.action} skipped: ${outcome.text}`; break }
          lines.push(`#${index + 1} ${outcome.text}`)
          if (outcome.verification === 'unconfirmed' && index < actions.length - 1) {
            failure = `#${index + 1} ${input.action} could not be confirmed; later actions depend on it.`
            break
          }
          await sleep(60, undefined, { signal: call.signal })
          // Quiet / background modes work beside the user: their own typing and clicks don't stop the batch.
          if (computer.settings().pauseOnUserInput && !computer.isQuiet(call.session) && (computer.overlay.userTypedSince(stepStart - 1) || computer.overlay.hasUserActions?.())) {
            const notes = await computer.drainUserActionNotes()
            const kind = notes ? 'intervened with mouse/keyboard' : 'typed on the keyboard'
            failure = `#${index + 1} done, but the user ${kind} meanwhile; remaining actions stopped.${notes} Re-check the screen before continuing.`
            break
          }
        } catch (error) {
          if (call.signal.aborted) { await computer.releaseHeld(); throw error }
          failure = `#${index + 1} ${input.action} failed: ${error instanceof Error ? error.message : String(error)}`
          break
        }
      }
      const done = lines.join('\n')
      const summary = failure === undefined
        ? `All ${actions.length} actions done.\n${done}`
        : `Stopped: ${failure}${done ? `\nCompleted before it:\n${done}` : ''}\nRemaining actions were skipped.`
      if (endedWithZoom && failure === undefined) return zoomed ? withShot(host, summary, zoomed, call, 'zoom') : { text: summary }
      // A failed batch always shows the screen: the model has to see where it stopped.
      if (failure === undefined && finish === 'none') return { text: `${summary}\n${await computer.describeForeground()}` }
      if (failure === undefined && finish === 'text') {
        await computer.settle(call.signal)
        return { text: `${summary}\n${await windowText(computer, call, undefined, undefined).catch(error => `Could not read the window text: ${error instanceof Error ? error.message : String(error)}`)}` }
      }
      if (skippedImage) return withShot(host, summary, skippedImage, call)
      // A batch that ends with a wait has already waited for the screen: do not wait a second time.
      const waited = failure === undefined && actions[actions.length - 1]?.action === 'wait'
      const shot = call.vision && computer.settings().autoScreenshot
        ? await (waited ? Promise.resolve() : computer.settle(call.signal)).then(() => computer.freshShot(detail))
        : undefined
      return withShot(host, shot === undefined ? `${summary}\n${await computer.describeForeground()}` : summary, shot, call)
      })
    },
    presentCall: args => card(`电脑操作 · 批量 ${(args as { actions?: unknown[] }).actions?.length ?? 0} 步`),
  }))

  tools.push(defineTool({
    name: 'open_application',
    description: 'Open an app by name (e.g. "Chrome", "记事本", "微信", "Excel"), an .exe path, or a URL, or bring it to the front if it is already running. Faster and more reliable than clicking the taskbar or Start menu. Includes a screenshot when automatic screenshots are enabled and the model supports images.',
    parameters: {
      name: { type: 'string', required: true, description: 'App name as shown in the Start menu, an executable path, or an http(s) URL.' },
      new_instance: { type: 'boolean', description: 'Open a separate browser window for a URL, or start another app instance. Use only when explicitly requested.' },
    },
    output,
    timeoutMs: 30 * 60_000,
    async execute(args, exec): Promise<Value> {
      const call = await host.context(exec)
      return computer.lease.withLease(call.session, call.signal, async () => {
        const text = await openApp(String((args as { name: string }).name ?? ''), (args as { new_instance?: boolean }).new_instance === true, call)
        if (!call.vision || !computer.settings().autoScreenshot) return { text }
        await computer.settle(call.signal)
        return withShot(host, text, await computer.screenshot(), call)
      })
    },
    presentCall: args => card(`打开应用 · ${(args as { name?: string }).name ?? ''}`),
  }))

  /** Open an app or bring it forward; returns what happened, the foreground window and the app's skill notes. */
  async function openApp(rawName: string, newInstance: boolean, call: CallContext): Promise<string> {
    {
      const name = rawName.trim()
      if (name === '') throw new Error('name is required.')
      if (isCommandInterpreter(name)) {
        throw new Error(`Refused to launch command interpreter or script host "${name}" via open_application. Use the dedicated shell tool instead.`)
      }
      const settings = computer.settings()
      const isUrl = /^https?:\/\//i.test(name)
      // ms-settings:display and friends open the Settings app.
      const appName = /^ms-settings:/i.test(name) ? '设置' : name
      if (settings.accessMode === 'per-app' && !isUrl && computer.access.missing(call.session, [appName]).length > 0) {
        const running = (await computer.windows()).find(win => appMatches(appName, win))
          ?? (await computer.backgroundApps(false)).find(win => appMatches(appName, win))
        if (!running || !computer.access.isGranted(call.session, running)) {
          // A session that never prompts would have this request approved without asking:
          // grant it here instead of costing the model a failed call and a request_access round.
          if (call.autoApprove !== true || normalizeApp(appName).includes('deepseek harness')) {
            throw new Error(`"${appName}" is not granted for this session. Call request_access with ["${appName}"] first.`)
          }
          computer.access.grant(call.session, [appName])
        }
      }
      await computer.overlay.begin(call.agent, `打开 ${name}`)
      await computer.overlay.yieldToUser(call.signal, false)
      const before = await computer.foreground()
      const quiet = computer.isQuiet(call.session)
      if (isUrl && !newInstance && before?.exe.toLowerCase() === 'chrome.exe' && before.className.startsWith('Chrome_WidgetWin')) {
        const tab = await readBrowserTab(computer.helper, before)
        if (tab?.tab && typeof tab.url === 'string') {
          const denial = computer.access.denial(call.session, before, call.autoApprove ? 'allow-all' : settings.accessMode, settings.blockedApps, 'open a new tab in')
          if (denial) throw new Error(denial)
          if (settings.harnessUrl && isHarnessAddress(tab.url, settings.harnessUrl)) {
            computer.overlay.rememberWebHost(before, tab.tab)
            if (!computer.overlay.isRememberedWebWindow(before))
              throw new Error('The current browser shows another DeepSeek Harness session. Switch to the intended browser window before opening the URL.')
          }
          if (call.signal.aborted) throw new Error('Cancelled.')
          const opened = await computer.helper.call<{ tab: string }>('browser_open_tab', {
            hwnd: before.hwnd, pid: before.pid, tab: tab.tab, url: name,
          }, 12_000)
          if (!opened?.tab || opened.tab === tab.tab) throw new Error('The browser did not confirm a separate work tab.')
          computer.overlay.rememberWorkTab(before, opened.tab)
          if (settings.accessMode === 'per-app' && call.autoApprove) computer.access.grant(call.session, [before.exe])
          return `Opened ${name} in a new tab of the current ${before.exe} window. ${await computer.describeForeground()}${skillNote(call.session, name, before)}`
        }
        throw new Error('Could not verify the current browser tab. Bring a regular browser tab into view and retry. Use new_instance only if a separate window is wanted.')
      }
      let how: string
      let openedUrlWindow: WindowInfo | undefined
      let hiddenLaunch: { path: string; label: string } | undefined
      const isUri = isUrl || /^[a-z][a-z0-9+.-]+:(?![\/])/i.test(name)
      const matches = (win: WindowInfo): boolean => !isHostWindow(win) && appMatches(name, win)
      const running = isUri || newInstance ? undefined : before && matches(before) ? before : (await computer.windows()).find(matches)
      // Closed to the system tray (QQ, 微信...): click its tray icon like the user
      // would. Launching it again starts a second instance (a second login).
      const hidden = running || isUri || newInstance ? undefined : (await computer.backgroundApps(false)).find(win => !isHostWindow(win) && appMatches(name, win))
      if (running && quiet) {
        const denial = computer.access.denial(call.session, running, settings.accessMode, settings.blockedApps, 'focus')
        if (denial) throw new Error(denial)
        await computer.unminimizeQuietly(running)
        computer.setWork(running)
        how = `${running.exe} ("${running.title.slice(0, 60)}") is the work window now; it stays where it is (not brought to the front).`
      } else if (running) {
        const denial = computer.access.denial(call.session, running, settings.accessMode, settings.blockedApps, 'focus')
        if (denial) throw new Error(denial)
        const result = await computer.focus(running)
        how = result.focused ? `Brought ${running.exe} ("${running.title.slice(0, 60)}") to the front.` : `Tried to bring ${running.exe} to the front, but Windows kept another window focused.`
      } else if (hidden) {
        const restored = await computer.helper.call<{ icon: boolean; window?: WindowInfo & { focused: boolean } }>('tray_restore', { exe: hidden.exe }, 20_000)
        if (restored.window) computer.noteFromTray(restored.window.hwnd)
        how = restored.window
          ? `${hidden.exe} was already running in the system tray: restored its window from the tray icon (no second instance started).`
          : `${hidden.exe} is already running in the background${restored.icon ? ' (system tray)' : ''}, but its window did not come back automatically. Open it from its notification-area icon (click ^ "show hidden icons" on the taskbar first). Do not launch it again (that starts a second instance and login), and never force its hidden window visible from a shell (Electron / Qt apps freeze).`
      } else if (computer.mode(call.session) === 'background' && !isUri && (hiddenLaunch = await backgroundTarget(name)) !== undefined) {
        // Background mode: the program runs on the hidden background desktop, never on the user's screen.
        const started = await computer.helper.call<{ pid: number; window?: WindowInfo }>('desktop_launch', { path: hiddenLaunch.path, waitMs: 10_000 }, 25_000)
        if (started.window) {
          computer.setWork(started.window)
          how = `Started "${hiddenLaunch.label}" on the background desktop: its window "${started.window.title.slice(0, 60)}" is the work window. The user cannot see it; work it with background actions and screenshots (they show this window alone), and close it (windows action close) when done. Its window cannot be moved to the user's screen.`
        } else {
          how = `Started "${hiddenLaunch.label}" on the background desktop (pid ${started.pid}), but it has shown no window yet: list windows in a moment. If it never shows one, it may hand off to an instance that is already running; then ask the user or use request_access with foreground: true.`
        }
      } else {
        const apps = isUri ? [] : await computer.helper.call<Array<{ name: string; id: string }>>('apps', { query: name, limit: 5 }, 30_000)
        const app = apps[0]
        const existing = isUrl ? new Set((await computer.windows()).map(win => win.hwnd)) : undefined
        const browser = isUrl ? await computer.helper.call<{ exe: string }>('open_url', { url: name }) : undefined
        if (app) await computer.helper.call('launch', { appId: app.id })
        else if (!isUrl) await computer.helper.call('launch', { target: name })
        how = app ? `Launched "${app.name}".` : isUrl ? `Requested a new browser window for ${name}.` : `Started "${name}".`
        // Wait for the new window to take the foreground. Explorer's desktop and
        // taskbar do not count, but a File Explorer window (CabinetWClass) does.
        for (let i = 0; i < 80; i++) {
          await sleep(100, undefined, { signal: call.signal })
          const now = await computer.foreground()
          if (browser) {
            if (now?.exe.toLowerCase() === browser.exe && !existing!.has(now.hwnd)) {
              openedUrlWindow = now
              how = `Opened ${name} in a new browser window.`
              // Give a brand-new browser window a moment to leave its blank "无标题 / New Tab" placeholder before screenshotting.
              const blankTitle = (t: string): boolean => /^(?:$|无标题|untitled|new tab|新标签页|about:blank)(?:\s*[-–—].*)?$/i.test(t.trim())
              if (blankTitle(now.title)) {
                for (let j = 0; j < 12; j++) {
                  await sleep(200, undefined, { signal: call.signal })
                  const cur = await computer.foreground().catch(() => undefined)
                  if (!cur || cur.hwnd !== now.hwnd || !blankTitle(cur.title)) break
                }
              }
              break
            }
            continue
          }
          if (now && now.hwnd !== before?.hwnd && !isHostWindow(now) && !isTransientShell(now) && (now.exe.toLowerCase() !== 'explorer.exe' || now.className === 'CabinetWClass')) break
          // The app's window is up but something transient (the IME bar) holds the foreground: bring it forward.
          if (i >= 10 && i % 10 === 0 && !isUri) {
            const opened = (await computer.windows()).find(win => !isHostWindow(win) && appMatches(name, win))
            if (opened) { await computer.focus(opened).catch(() => undefined); break }
          }
        }
      }
      let fg = await computer.foreground()
      if (quiet && !running) {
        // A new window takes the foreground when it opens: it becomes the work window and the user gets theirs back.
        if (fg && !isHostWindow(fg) && fg.hwnd !== before?.hwnd) {
          computer.setWork(fg)
          if (before) {
            await computer.focus(before).catch(() => undefined)
            how += ` It is the work window now; the user's window ${before.exe} was put back in front.`
          }
        }
      }
      if (quiet && running) fg = running
      if (hiddenLaunch) fg = await computer.workWindow() ?? fg
      // The user approved this app by name; remember which executable it turned out to be.
      if (fg && !isHostWindow(fg) && settings.accessMode === 'per-app' && (isUrl ? openedUrlWindow?.hwnd === fg.hwnd && openedUrlWindow.pid === fg.pid : computer.access.missing(call.session, [appName]).length === 0)) {
        computer.access.grant(call.session, [fg.exe])
      }
      const isOfficeApp = (exe: string, req: string): boolean => /^(winword|excel|powerpnt|wps|et|wpp)(?:\.exe)?$/i.test(exe) || /^(word|excel|powerpoint|ppt|wps)$/i.test(req.trim())
      const officeTip = host.hasOfficePlugin?.() && isOfficeApp(fg?.exe ?? '', name)
        ? '\n(Tip: @copylee/dsh-office COM tools are active — prefer office_* tools for direct background Word/Excel/PowerPoint document editing instead of GUI clicks.)'
        : ''
      return `${how} ${await computer.describeForeground()}${officeTip}${skillNote(call.session, name, fg)}`
    }
  }

  /**
   * What background mode can start on the hidden desktop: a desktop program
   * (an .exe, or a shortcut to one), or a Store app through its app execution
   * alias (Notepad, Paint...: packaged desktop apps run on the desktop they are
   * started on). Not a URL or an app without an alias (Calculator and other UWP
   * apps), which Windows starts on the user's desktop.
   */
  async function backgroundTarget(name: string): Promise<{ path: string; label: string } | undefined> {
    if (/^[a-z]:[\\/].+\.(exe|lnk)$/i.test(name)) return { path: name, label: name.split(/[\\/]/).pop() ?? name }
    const apps = await computer.helper.call<Array<{ name: string; id: string }>>('apps', { query: name, limit: 5 }, 30_000).catch(() => [])
    const app = apps[0]
    if (!app) return undefined
    const m = /^(exe|lnk):(.+)$/i.exec(app.id)
    if (m) return { path: m[2]!, label: app.name }
    const alias = packageAlias(app.id, name)
    return alias ? { path: alias, label: app.name } : undefined
  }

  /** The app execution alias of a Store app ("<PackageFamilyName>!App"), if its package has one. */
  function packageAlias(appId: string, query: string): string | undefined {
    const family = /^([\w.-]+_[a-z0-9]{13})!/i.exec(appId)?.[1]
    const local = process.env.LOCALAPPDATA
    if (!family || !local) return undefined
    const dir = join(local, 'Microsoft', 'WindowsApps', family)
    let exes: string[]
    try { exes = readdirSync(dir).filter(f => /\.exe$/i.test(f)) } catch { return undefined }
    const q = normalizeApp(query)
    const best = exes.find(f => q !== '' && normalizeApp(f.replace(/\.exe$/i, '')) === q) ?? exes[0]
    return best ? join(dir, best) : undefined
  }

  /** Skills already handed to a session, so each is attached once. */
  const told = new Map<string, Set<string>>()

  /** The app's skill, appended to open_application's result the first time in a session. */
  function skillNote(session: string, name: string, win: WindowInfo | undefined): string {
    const skill = host.skills?.find(name, win && !isHostWindow(win) ? win : undefined)
    if (!skill) return host.skills ? '\n(No app skill for this app yet: if you have to work out how it behaves, record the reusable part with app_skill append when you are done.)' : ''
    let seen = told.get(session)
    if (!seen) told.set(session, seen = new Set())
    if (seen.has(skill.id)) return ''
    seen.add(skill.id)
    return `\n\nYour skill notes for ${skill.app} (app_skill; correct them if they turn out wrong):\n${skill.content}`
  }

  /** Put back what the task changed: re-minimize restored windows, report the ones it opened. */
  async function tidy(call: CallContext): Promise<Value> {
    await computer.overlay.begin(call.agent, '整理窗口')
    const rows = (await computer.windows()).filter(win => !isHostWindow(win))
    const minimized: string[] = []
    for (const win of rows) {
      const origin = computer.origin(win)
      if (origin !== 'minimized' && origin !== 'tray') continue
      await computer.helper.call('window_cmd', { hwnd: win.hwnd, op: 'minimize' }).catch(() => {})
      minimized.push(`${win.exe} ("${win.title.slice(0, 40)}")`)
    }
    const opened = rows.filter(win => computer.origin(win) === 'opened')
    const lines = [
      minimized.length ? `Minimized again (they were minimized or in the tray before): ${minimized.join(', ')}.` : 'Nothing to minimize again.',
      opened.length
        ? `Opened during this task, still open:\n${opened.map(win => `hwnd=${win.hwnd} | ${win.exe} | "${win.title.slice(0, 60)}"`).join('\n')}\nClose the ones the user does not need (windows close); keep any that shows the result they asked for.`
        : 'No windows opened during this task are left.',
    ]
    return { text: lines.join('\n') }
  }

  tools.push(defineTool({
    name: 'windows',
    description: 'List top-level windows (with process .exe names), or focus / minimize / maximize / restore / close one. Use it to find the right window instead of guessing from titles; the "DeepSeek Harness.exe" window is your own chat UI.',
    parameters: {
      action: { type: 'string', enum: ['list', 'focus', 'minimize', 'maximize', 'restore', 'close', 'tidy'], required: true, description: 'tidy: when the task is done, minimize again every window that was minimized or in the system tray before you started, and list the windows you opened.' },
      hwnd: { type: 'integer', description: 'Window handle from list.' },
      name: { type: 'string', description: 'Alternative to hwnd: exe or title fragment.' },
    },
    output,
    async execute(args, exec): Promise<Value> {
      const call = await host.context(exec)
      const { action, hwnd, name } = args as { action: string; hwnd?: number; name?: string }
      if (action === 'list') {
        const rows = await computer.windows()
        const lines = await Promise.all(rows.map(async win => `hwnd=${win.hwnd} | ${win.exe} | "${win.title.slice(0, 70)}"${win.foreground ? ' | FOREGROUND' : ''}${win.elevated ? ' | elevated (admin)' : ''}${win.minimized ? ' | minimized' : ` | ${await computer.windowBox(win)}`}${isHostWindow(win) ? ' | (your own DeepSeek Harness chat window)' : ''}${ORIGIN[computer.origin(win) ?? ''] ?? ''}`))
        const tray = (await computer.backgroundApps()).filter(win => win.tray && !isHostWindow(win))
        if (tray.length > 0) lines.push(`Running in the system tray without a window (open_application restores them; never relaunch them): ${tray.map(win => `${win.exe} ("${win.title.slice(0, 30)}")`).join(', ')}`)
        return { text: lines.join('\n') || 'No windows.' }
      }
      return computer.lease.withLease(call.session, call.signal, async () => {
        if (action === 'tidy') return tidy(call)
        const rows = await computer.windows()
        const target = hwnd !== undefined
          ? rows.find(win => win.hwnd === hwnd)
          // By name: the program first, then a title match; DeepSeek Harness's own
          // window (whose title often quotes the task, e.g. "用 Chrome 打开…") last.
          : name ? rows.find(win => !isHostWindow(win) && appMatches(name, win))
            ?? rows.find(win => !isHostWindow(win) && win.title.toLowerCase().includes(name.toLowerCase()))
            ?? rows.find(win => appMatches(name, win)) : undefined
        if (!target) throw new Error('Window not found; call windows with action "list". An app closed to the system tray has no window: bring it back with open_application.')
        const settings = computer.settings()
        const denial = computer.access.denial(call.session, target, settings.accessMode, settings.blockedApps, action)
        // Minimizing is harmless and reversible: allowed for any window, so you can clear what is in the way.
        if (denial && action !== 'minimize') throw new Error(denial)
        await computer.overlay.begin(call.agent, `窗口 ${action}`)
        await computer.overlay.yieldToUser(call.signal, false)
        if (action === 'close') {
          if (computer.overlay.isRememberedWebWindow(target)) throw new Error('This window contains the protected DeepSeek Harness Web tab.')
          await computer.assertAllowed(call, target, 'close')
        }
        let text: string
        if (action === 'focus' && computer.isQuiet(call.session)) {
          await computer.unminimizeQuietly(target)
          computer.setWork(target)
          text = `${target.exe} ("${target.title.slice(0, 60)}") is the work window now; it stays behind the user's windows and your screenshots draw it in.`
        } else if (action === 'focus') {
          const result = await computer.focus(target, call)
          text = result.focused ? `Focused ${target.exe} ("${target.title.slice(0, 60)}").` : `Windows refused to focus ${target.exe}; try clicking it.`
        } else {
          const h = await computer.helperFor(call, target, action)
          await h.call('window_cmd', { hwnd: target.hwnd, op: action })
          text = `${action} ${target.exe} ("${target.title.slice(0, 60)}") done.`
        }
        const shot = await computer.after([{ action: 'key' }], call)
        return withShot(host, shot ? text : `${text} ${await computer.describeForeground()}`, shot, call)
      })
    },
    presentCall: args => card((args as { action?: string }).action === 'tidy' ? '整理窗口' : `窗口 · ${(args as { action?: string }).action ?? ''}`),
  }))

  tools.push(defineTool({
    name: 'ui_elements',
    description: 'Read the foreground window (or a window by hwnd) through Windows UI Automation, Set-of-Marks annotated screenshot, Windows OCR, or local Chromium CDP. Default: clickable/editable UIA controls with center coordinates. With diff: true: return only added/changed/removed controls since the previous UIA read of this window (saves tokens). With marks: true: attach a numbered Set-of-Marks screenshot so you can click/type by target "#12". With text: true: plain text (auto-falls back to CDP when enabled, then OCR). With ocr: true: Windows OCR lines + center coordinates. With cdp: true: inspect visible DOM elements when CDP is enabled in settings.',
    parameters: {
      hwnd: { type: 'integer', description: 'Window handle; default foreground window.' },
      query: { type: 'string', description: 'Targeted UIA lookup: only return controls whose name or automationId contains this substring (fast C#-side filter).' },
      role: { type: 'string', description: 'Targeted UIA lookup: filter by UIA control role (e.g. "Button", "Edit", "CheckBox", "TabItem", "MenuItem").' },
      diff: { type: 'boolean', description: 'Incremental UIA diff: return only added, changed, and removed controls since the last read of this window (captures baseline on first call).' },
      marks: { type: 'boolean', description: 'Return a Set-of-Marks numbered screenshot alongside the element list so you can target controls by "#1", "#2", ...' },
      text: { type: 'boolean', description: 'Return the window\'s text content instead of the element list.' },
      ocr: { type: 'boolean', description: 'Recognize visible text lines with center coordinates. Supply query to locate every exact occurrence of a label within those lines.' },
      cdp: { type: 'boolean', description: 'Inspect visible DOM controls directly over a local Chrome/Edge CDP port when enabled in settings (falls back cleanly if unavailable).' },
      tail: { type: 'integer', description: 'text: how many characters from the end to return (default 4000, max 20000); new content is usually at the end.' },
      include_text: { type: 'boolean', description: 'Also list static text elements.' },
      max: { type: 'integer', description: 'Max elements (default 120).' },
    },
    output,
    timeoutMs: 30_000,
    async execute(args, exec): Promise<Value> {
      const call = await host.context(exec)
      if (computer.overlay.isControlStopped?.(call.agent)) throw new Error(CONTROL_STOPPED_MESSAGE)
      const { hwnd: hwndArg, query, role, diff, marks, include_text: includeText, max, text, ocr, cdp, tail } = args as { hwnd?: number; query?: string; role?: string; diff?: boolean; marks?: boolean; include_text?: boolean; max?: number; text?: boolean; ocr?: boolean; cdp?: boolean; tail?: number }
      return computer.lease.withLease(call.session, call.signal, async () => {
        // Quiet / background modes read the work window (it may be behind the user's windows).
        const hwnd = hwndArg ?? (computer.isQuiet(call.session) ? (await computer.workWindow())?.hwnd : undefined)
        const targetWin = hwnd === undefined
          ? await computer.foreground().catch(() => undefined)
          : (await computer.windows().catch(() => [])).find(w => w.hwnd === hwnd)
        if (targetWin) computer.assertReadable(call, targetWin, 'read UI elements of')

        if (marks === true) {
          const h = await computer.helperFor(call, targetWin, 'read UI elements of', false)
          const { window: win, elements, shot } = await computer.marks(hwnd, max ?? 120, h)
          if (win.exe) computer.assertReadable(call, win as WindowInfo, 'read UI elements of')
          const lines: string[] = []
          for (const [index, el] of elements.entries()) {
            const num = el.mark ?? index + 1
            const center = await computer.toModel({ x: el.x + el.width / 2, y: el.y + el.height / 2 })
            const flags = [el.password ? 'password' : '', el.value !== undefined ? `value="${el.value}"` : '', el.checked !== undefined ? (el.checked ? 'checked' : 'unchecked') : '', el.disabled ? 'disabled' : '', el.editable ? 'editable' : ''].filter(Boolean).join(' ')
            lines.push(`[#${num}] ${el.role} "${el.name}" @ (${center.x}, ${center.y})${flags ? ` ${flags}` : ''}`)
          }
          const head = `${win.exe ?? 'window'} — "${String(win.title ?? '').slice(0, 80)}": ${elements.length} Set-of-Marks elements (use target "#<number>" to click or type; marks expire after the next action or window change).`
          return withShot(host, lines.length ? `${head}\n${lines.join('\n')}` : head, shot, call)
        }
        if (cdp === true) {
          const s = computer.settings()
          if (!s.cdpEnabled && s.cdpPort <= 0) {
            return { text: 'Chromium CDP fast-lane is disabled in settings (cdpEnabled: false). Enable it in plugin settings or use ui_elements without cdp / ui_elements({ marks: true }).' }
          }
          const fg = targetWin ?? await computer.foreground().catch(() => undefined)
          if (fg) computer.assertReadable(call, fg, 'read browser DOM of', true)
          const snap = await readCdpElements({
            ...(s.cdpPort > 0 ? { ports: [s.cdpPort] } : {}),
            ...(fg?.title ? { titleHint: fg.title } : {}),
            ...(s.harnessUrl ? { harnessUrl: s.harnessUrl } : {}),
          }).catch(() => undefined)
          if (snap) {
            const limit = Math.min(200, Math.max(10, max ?? 120))
            const lines = snap.elements.slice(0, limit).map((el, i) => {
              const flags = [el.password ? 'password' : '', el.value !== undefined ? `value="${el.value}"` : '', el.editable ? 'editable' : '', el.selector ? `selector=${el.selector}` : ''].filter(Boolean).join(' ')
              return `[${i}] ${el.role} "${el.name}" viewport=(${el.x + Math.round(el.width / 2)}, ${el.y + Math.round(el.height / 2)})${flags ? ` ${flags}` : ''}`
            })
            return { text: `CDP (port ${snap.port}) — "${snap.title.slice(0, 80)}" (${snap.url}): ${snap.elements.length} DOM elements.\n${lines.join('\n')}` }
          }
          return { text: 'No matching local Chromium CDP tab found (strict active-tab match; refusing to read unrelated tabs). Use ui_elements without cdp, or ui_elements({ marks: true }) / ui_elements({ ocr: true }).' }
        }
        if (ocr === true) {
          const result = await computer.ocr(hwnd)
          if (result.exe) computer.assertReadable(call, result as WindowInfo, 'read OCR text from')
          const limit = Math.min(400, Math.max(10, max ?? 120))
          const lines: string[] = []
          const label = query?.trim()
          const boxes = label ? ocrLabelBoxes(result.lines ?? [], label) : result.lines ?? []
          for (const [index, line] of boxes.slice(0, limit).entries()) {
            const center = await computer.toModel({ x: line.x + line.width / 2, y: line.y + line.height / 2 })
            const context = 'lineText' in line && typeof line.lineText === 'string' && line.lineText !== line.text
              ? ` in "${line.lineText.slice(0, 120)}"` : ''
            lines.push(`[${index}] "${line.text}" @ (${center.x}, ${center.y})${center.offscreen ? ' other display' : ''}${context}`)
          }
          const kind = label ? `OCR matches for "${label}"` : 'OCR lines'
          const head = `${result.exe ?? 'screen'} — "${String(result.title ?? '').slice(0, 80)}": ${boxes.length} ${kind} (${result.language || 'auto'}).`
          if (label && !boxes.length) return { text: head }
          return { text: lines.length ? `${head}\n${lines.join('\n')}` : `${head} No readable text found by Windows OCR.` }
        }
        if (text === true) return { text: await windowText(computer, call, hwnd, tail) }
        const trimmedQuery = typeof query === 'string' ? query.trim() : ''
        const trimmedRole = typeof role === 'string' ? role.trim() : ''
        const uiaHelper = await computer.helperFor(call, targetWin, 'read UI elements of', false)
        if (trimmedQuery || trimmedRole) {
          const fast = await computer.findElements({
            ...(hwnd === undefined ? {} : { hwnd }),
            ...(trimmedQuery ? { query: trimmedQuery } : {}),
            ...(trimmedRole ? { role: trimmedRole } : {}),
            maxMatches: Math.min(120, Math.max(5, max ?? 24)),
          }, uiaHelper)
          let elements: UiElement[]
          let winInfo: Partial<WindowInfo>
          if (fast) {
            winInfo = fast
            elements = fast.elements
          } else {
            const fallback = await uiaHelper.call<WindowInfo & { elements: UiElement[] }>('ui', {
              ...(hwnd === undefined ? {} : { hwnd }), includeText: includeText === true, popups: true, maxNodes: Math.min(400, Math.max(10, max ?? 120)),
            }, 20_000)
            winInfo = fallback
            const qLow = trimmedQuery.toLowerCase()
            const rLow = trimmedRole.toLowerCase()
            elements = fallback.elements.filter(el =>
              (!rLow || el.role.toLowerCase() === rLow)
              && (!qLow || el.name.toLowerCase().includes(qLow) || (el.automationId?.toLowerCase().includes(qLow) ?? false)),
            ).slice(0, Math.min(120, Math.max(5, max ?? 24)))
          }
          if (winInfo.exe) computer.assertReadable(call, winInfo as WindowInfo, 'read UI elements of')
          const lines: string[] = []
          for (const [index, el] of elements.entries()) {
            const center = await computer.toModel({ x: el.x + el.width / 2, y: el.y + el.height / 2 })
            const flags = [el.password ? 'password' : '', el.value !== undefined ? `value="${el.value}"` : '', el.checked !== undefined ? (el.checked ? 'checked' : 'unchecked') : '', el.disabled ? 'disabled' : '', el.automationId ? `automationId=${JSON.stringify(el.automationId)}` : '', el.editable ? 'editable' : ''].filter(Boolean).join(' ')
            lines.push(`[${index}] ${el.role} "${el.name}" @ (${center.x}, ${center.y})${flags ? ` ${flags}` : ''}`)
          }
          const filterDesc = [trimmedRole ? `role=${trimmedRole}` : '', trimmedQuery ? `query="${trimmedQuery}"` : ''].filter(Boolean).join(', ')
          const head = `${winInfo.exe ?? 'window'} — "${String(winInfo.title ?? '').slice(0, 80)}": ${elements.length} matching elements (${filterDesc}).`
          return { text: lines.length ? `${head}\n${lines.join('\n')}` : `${head} No matching controls found.` }
        }
        const maxNodes = Math.min(400, Math.max(10, max ?? 120))
        const result = await uiaHelper.call<WindowInfo & { elements: UiElement[] }>('ui', {
          ...(hwnd === undefined ? {} : { hwnd }), includeText: includeText === true, popups: true, maxNodes,
        }, 20_000)
        if (result.exe) computer.assertReadable(call, result, 'read UI elements of')
        const formatEl = async (prefix: string, el: UiElement, suffix = ''): Promise<string> => {
          const center = await computer.toModel({ x: el.x + el.width / 2, y: el.y + el.height / 2 })
          const flags = [el.password ? 'password' : '', el.value !== undefined ? `value="${el.value}"` : '', el.checked !== undefined ? (el.checked ? 'checked' : 'unchecked') : '', el.disabled ? 'disabled' : '', el.automationId ? `automationId=${JSON.stringify(el.automationId)}` : '', el.focusable !== undefined ? `focusable=${el.focusable}` : '', el.editable ? 'editable' : '', center.offscreen ? 'other display' : ''].filter(Boolean).join(' ')
          return `${prefix} ${el.role} "${el.name}" @ (${center.x}, ${center.y})${flags ? ` ${flags}` : ''}${suffix}`
        }
        const winHwnd = typeof result.hwnd === 'number' ? result.hwnd : targetWin?.hwnd
        const diffScope = typeof winHwnd === 'number'
          ? { sessionId: call.session, hwnd: winHwnd, pid: result.pid ?? targetWin?.pid, queryProfile: `${includeText === true ? '1' : '0'}:${maxNodes}` }
          : undefined
        if (diff === true && diffScope) {
          const delta = computer.uiDiff.diff(diffScope, String(result.title ?? ''), result.elements)
          if (!delta.isBaseline) {
            const lines: string[] = []
            if (delta.titleChanged) lines.push(`~ Title: "${String(delta.previousTitle ?? '').slice(0, 50)}" -> "${String(result.title ?? '').slice(0, 50)}"`)
            for (const el of delta.added) lines.push(await formatEl('+', el))
            for (const ch of delta.changed) lines.push(await formatEl('~', ch.element, ` [${ch.changes.join(', ')}]`))
            for (const el of delta.removed) lines.push(`- ${el.role} "${el.name}"`)
            const summary = `${result.exe} — "${String(result.title ?? '').slice(0, 80)}": diff +${delta.added.length} added, ~${delta.changed.length} changed, -${delta.removed.length} removed (${delta.unchangedCount} unchanged omitted).`
            return { text: lines.length ? `${summary}\n${lines.join('\n')}` : `${summary} No UI control changes.` }
          }
        } else if (diffScope) {
          computer.uiDiff.record(diffScope, String(result.title ?? ''), result.elements)
        }
        const lines: string[] = []
        for (const [index, el] of result.elements.entries()) {
          lines.push(await formatEl(`[${index}]`, el))
        }
        const head = `${result.exe} — "${String(result.title ?? '').slice(0, 80)}": ${result.elements.length} elements${diff === true ? ' (baseline captured; next diff: true returns changes only)' : ''}.`
        return { text: lines.length ? `${head}\n${lines.join('\n')}` : `${head} This window exposes no UI Automation elements; use ui_elements with ocr: true or screenshots.` }
      }).then(value => text === true ? value : { ...value, text: capObservation(value.text) })
    },
    presentCall: args => {
      const a = args as { ocr?: boolean; marks?: boolean; cdp?: boolean; diff?: boolean }
      return card(a.marks ? '编号标图 (Set-of-Marks)' : a.cdp ? 'CDP 读取网页元素' : a.ocr ? 'OCR 识别文字' : a.diff ? '增量读取界面变化' : '读取界面元素')
    },
  }))

  tools.push(defineTool({
    name: 'clipboard',
    description: 'Read or write the clipboard text. Writes stay out of Windows clipboard history, and the user clipboard is restored when you finish. To enter long text, prefer computer type (it pastes for you); never set the clipboard from a shell.',
    parameters: {
      action: { type: 'string', enum: ['read', 'write'], required: true },
      text: { type: 'string', description: 'Text to write.' },
    },
    output,
    async execute(args, exec): Promise<Value> {
      const call = await host.context(exec)
      if (computer.overlay.isControlStopped?.(call.agent)) throw new Error(CONTROL_STOPPED_MESSAGE)
      const { action, text } = args as { action: 'read' | 'write'; text?: string }
      return computer.lease.withLease(call.session, call.signal, async () => {
        if (action === 'write') {
          computer.clipboardAgent = call.agent
          await computer.helper.call('clipboard_set', { text: text ?? '', agent: true })
          return { text: `Clipboard set (${(text ?? '').length} characters).` }
        }
        const fg = await computer.foreground().catch(() => undefined)
        if (fg && !isHostWindow(fg)) computer.assertReadable(call, fg, 'read clipboard while focused on', true)
        const result = await computer.helper.call<{ text: string }>('clipboard_get')
        return { text: result.text === '' ? 'Clipboard has no text.' : `Clipboard text:\n${result.text.slice(0, 20_000)}` }
      })
    },
    presentCall: args => card(`剪贴板 · ${(args as { action?: string }).action === 'write' ? '写入' : '读取'}`),
  }))

  tools.push(defineTool({
    name: 'show_user',
    description: 'Circle something on the user\'s screen with a short note: a password or code only they may enter, a choice that is theirs, a CAPTCHA, or the item you mean. wait: true pauses until they press continue and returns a fresh screenshot; prefer it to stopping and asking in chat.',
    parameters: {
      text: { type: 'string', required: true, description: 'Short note in the user\'s language, e.g. "请在这里输入密码，输完点继续".' },
      target: { type: 'string', description: 'Control to circle: visible name or "#12".' },
      region: { type: 'array', items: { type: 'number' }, description: 'Or [x1, y1, x2, y2] in screenshot pixels.' },
      coordinate: { ...coordinate, description: 'Or [x, y] in screenshot pixels.' },
      wait: { type: 'boolean', description: 'Wait for the user to press continue.' },
      choices: { type: 'array', items: { type: 'string' }, description: 'Or 2-8 candidates to ring (names, "#12" or "x1,y1,x2,y2"); the user clicks one and you get which. text is the question.' },
    },
    output,
    timeoutMs: 30 * 60_000,
    async execute(args, exec): Promise<Value> {
      const call = await host.context(exec)
      const input = args as { text?: string; target?: string; region?: number[]; coordinate?: number[]; wait?: boolean; choices?: unknown[] }
      const text = String(input.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
      if (text === '') throw new Error('show_user needs text: what the user should look at or do.')
      const choices = Array.isArray(input.choices) ? input.choices.map(c => String(c ?? '').trim()).filter(c => c !== '') : []
      if (Array.isArray(input.choices) && (choices.length < 2 || choices.length > 8)) throw new Error('choices needs 2 to 8 candidates.')
      return computer.lease.withLease(call.session, call.signal, async () => {
        await computer.overlay.begin(call.agent, `圈给你看：${text}`)
        if (choices.length > 0) {
          const rects: Array<{ x: number; y: number; width: number; height: number; label: string }> = []
          for (const choice of choices) {
            const nums = /^\s*-?\d+(\.\d+)?\s*(,\s*-?\d+(\.\d+)?\s*){3}$/.test(choice) ? choice.split(',').map(Number) : undefined
            const rect = await computer.calloutRect(nums ? { region: nums } : { target: choice }, call.signal)
            rects.push({ ...rect, label: nums ? '' : rect.label })
          }
          const blocker = computer.overlay.handOffBlocker()
          if (blocker) {
            const list = choices.map((c, i) => `${i + 1}. ${c}`).join('; ')
            return { text: `${blocker} Offer these options there: ${list}.` }
          }
          const answer = await computer.overlay.pick(rects, rects.map(r => r.label), text, call.signal)
          await computer.drainUserActionNotes()
          let check = ''
          const picked = rects[answer.index]
          if (picked && picked.label !== '') {
            // The screen may have changed while the user chose: is the control still there?
            const now = await computer.calloutRect({ target: choices[answer.index]! }, call.signal).catch(() => undefined)
            const moved = now && (Math.abs(now.x + now.width / 2 - (picked.x + picked.width / 2)) > Math.max(24, picked.width / 2)
              || Math.abs(now.y + now.height / 2 - (picked.y + picked.height / 2)) > Math.max(24, picked.height / 2))
            check = !now ? ' It is no longer found on screen: take a screenshot before acting.' : moved ? ' It has moved since it was circled: take a screenshot before acting.' : ''
          }
          return { text: pickResult(answer, rects.map(r => r.label), choices, answer.ms) + check }
        }
        const rect = await computer.calloutRect(input, call.signal)
        const blocker = input.wait === true ? computer.overlay.handOffBlocker() : undefined
        const wait = input.wait === true && blocker === undefined
        await computer.helper.call('callout', { x: rect.x, y: rect.y, width: rect.width, height: rect.height, text, holdMs: wait ? 0 : 8000 })
        if (!wait) {
          return { text: `Circled ${rect.label} for the user with the note "${text}" (shown for 8 s).${blocker ? ` ${blocker}` : ''}` }
        }
        let ms: number
        try {
          ms = await computer.overlay.handOff(text, call.signal)
        } finally {
          await computer.helper.call('callout_clear', {}).catch(() => {})
        }
        const notes = await computer.drainUserActionNotes()
        const result = `The user pressed continue after ${Math.max(1, Math.round(ms / 1000))} s.${notes} Check the screen before going on.`
        if (!call.vision) return { text: result }
        return withShot(host, result, await computer.screenshot(), call)
      })
    },
    presentCall: args => card(`圈给你看 · ${String((args as { text?: unknown }).text ?? '').slice(0, 40)}`),
  }))

  tools.push(defineTool({
    name: 'switch_display',
    description: 'List displays or switch which display screenshots and coordinates refer to (multi-monitor setups).',
    parameters: {
      index: { type: 'integer', description: 'Display index to switch to; omit to just list.' },
    },
    output,
    async execute(args, exec): Promise<Value> {
      const call = await host.context(exec)
      if (computer.overlay.isControlStopped?.(call.agent)) throw new Error(CONTROL_STOPPED_MESSAGE)
      const { index } = args as { index?: number }
      if (index === undefined) {
        const rows = await computer.refreshDisplays()
        const list = rows.map((d, i) => `${i}: ${d.width}x${d.height} at (${d.x}, ${d.y}), ${Math.round(d.dpi / 96 * 100)}% scale${d.primary ? ', primary' : ''}${i === computer.currentIndex ? ' ← current' : ''}`).join('\n')
        return { text: list }
      }
      return computer.lease.withLease(call.session, call.signal, async () => {
        await computer.selectDisplay(index)
        const rows = await computer.refreshDisplays()
        const list = rows.map((d, i) => `${i}: ${d.width}x${d.height} at (${d.x}, ${d.y}), ${Math.round(d.dpi / 96 * 100)}% scale${d.primary ? ', primary' : ''}${i === computer.currentIndex ? ' ← current' : ''}`).join('\n')
        const shot = call.vision && computer.settings().autoScreenshot ? await computer.screenshot() : undefined
        return withShot(host, `Switched to display ${index}.\n${list}`, shot, call)
      })
    },
    presentCall: () => card('切换显示器'),
  }))

  tools.push(defineTool({
    name: 'request_access',
    description: 'Ask the user to let you control specific apps in this session (they approve in DeepSeek Harness). Call it before acting on an app, listing every app the task needs, e.g. ["Chrome", "记事本"]. Input to apps that are not granted is refused.',
    parameters: {
      apps: { type: 'array', items: { type: 'string' }, description: 'App names (Start-menu names or .exe names).' },
      foreground: { type: 'boolean', description: 'After NEEDS_FOREGROUND: ask for the foreground.' },
      reason: { type: 'string', description: 'Why, shown to the user.' },
    },
    output,
    async execute(args, exec): Promise<Value> {
      const call = await host.context(exec)
      const apps = ((args as { apps?: string[] }).apps ?? []).map(String).filter(app => app.trim() !== '')
      if ((args as { foreground?: boolean }).foreground === true) {
        if (computer.settings().workMode !== 'background') return { text: `Not in background mode (work mode is ${computer.settings().workMode}): no foreground grant is needed.` }
        // The approval itself happened in DeepSeek Harness before this ran (tools/pre-execute).
        computer.grantForeground(call.session)
        return { text: `The user let you use the foreground, mouse and keyboard for the rest of this turn (collaborative mode). Keep steps visible and short.${apps.length > 0 ? ' Apps were not granted by this call: call request_access with apps separately if needed.' : ''}` }
      }
      if (apps.length === 0) throw new Error('apps must list at least one app.')
      if (computer.settings().accessMode === 'allow-all') {
        return { text: 'Access mode is "allow all": every app except DeepSeek Harness and blocked apps can be controlled. No approval needed.' }
      }
      if (apps.some(app => normalizeApp(app).includes('deepseek harness'))) throw new Error('DeepSeek Harness itself cannot be controlled.')
      computer.access.grant(call.session, apps)
      return { text: `Granted for this session: ${computer.access.granted(call.session).join(', ')}. Open or focus them with open_application.` }
    },
    presentCall: args => card(`请求操控 · ${((args as { apps?: string[] }).apps ?? []).join('、')}`),
  }))

  if (host.skills) {
    const skills = host.skills
    tools.push(defineTool({
      name: 'app_skill',
      description: `Your notes and replayable action macros for operating specific apps (kept across sessions). open_application already returns the skill of the app it opens. Use "list"/"read"/"append"/"write" for reusable operating knowledge (shortcuts, quirks, never pixel coordinates). Use "save_macro"/"list_macros"/"delete_macro" to save parameterized computer_batch sequences (with {{param}} placeholders) that can be replayed via computer_batch({ macro, params }). Keep each skill under ${SKILL_MAX_CHARS} characters.`,
      parameters: {
        action: { type: 'string', enum: ['list', 'read', 'append', 'write', 'save_macro', 'list_macros', 'delete_macro'], required: true },
        app: { type: 'string', description: 'App name (read / append / write), or optional app tag for save_macro.' },
        content: { type: 'string', description: 'Markdown bullet points: the lines to add (append) or the whole skill (write).' },
        summary: { type: 'string', description: 'A few words on what the skill or macro covers.' },
        macro: { type: 'string', description: 'Macro name (save_macro / delete_macro).' },
        actions: {
          type: 'array', description: 'Ordered computer_batch actions to save as a replayable macro (save_macro); supports {{param}} placeholders in text/target/until.',
          items: { type: 'object', additionalProperties: false, properties: { ...actionProperties, action: { ...actionProperties.action, enum: BATCH_ACTIONS } } },
        },
      },
      output,
      isConcurrencySafe: () => false,
      async execute(args): Promise<Value> {
        const { action, app, content, summary, macro, actions } = args as { action: string; app?: string; content?: string; summary?: string; macro?: string; actions?: ActionInput[] }
        if (action === 'list_macros') {
          const rows = host.macros?.list() ?? []
          return { text: rows.length === 0 ? 'No saved action macros yet.' : rows.map(m => `${m.name}${m.app ? ` [${m.app}]` : ''}${m.description ? ` — ${m.description}` : ''} (${m.actions.length} steps${m.params.length ? `, params: ${m.params.join(', ')}` : ''})`).join('\n') }
        }
        if (action === 'save_macro') {
          if (!host.macros) throw new Error('Macro store is not available.')
          const saved = host.macros.save({
            name: String(macro ?? ''),
            ...(app ? { app } : {}),
            ...(summary ? { description: summary } : {}),
            actions: actions ?? [],
          })
          return { text: `Saved macro "${saved.name}" (${saved.actions.length} steps${saved.params.length ? `, params: ${saved.params.join(', ')}` : ''}). Replay with computer_batch({ macro: ${JSON.stringify(saved.name)} }).` }
        }
        if (action === 'delete_macro') {
          if (!host.macros) throw new Error('Macro store is not available.')
          const name = String(macro ?? '').trim()
          if (name === '') throw new Error('macro name is required.')
          return { text: host.macros.remove(name) ? `Deleted macro "${name}".` : `No macro named "${name}".` }
        }
        if (action === 'list') {
          const rows = skills.list()
          return { text: rows.length === 0 ? 'No app skills yet.' : rows.map(skill => `${skill.app}${skill.summary ? ` — ${skill.summary}` : ''} (${skill.content.length} chars)`).join('\n') }
        }
        const name = String(app ?? '').trim()
        if (name === '') throw new Error('app is required.')
        if (action === 'read') {
          const skill = skills.find(name, await computer.foreground().catch(() => undefined))
          return { text: skill ? `Skill for ${skill.app}:\n${skill.content}` : `No skill for "${name}" yet. If you work out how this app behaves, record it with app_skill append.` }
        }
        const text = String(content ?? '').trim()
        if (text === '') throw new Error('content is required.')
        // Remember which executable the app is, so the skill is found by window later.
        const fg = await computer.foreground().catch(() => undefined)
        // (UWP apps all run as ApplicationFrameHost.exe: that name would match every one of them.)
        const match = fg && !isHostWindow(fg) && appMatches(name, fg) && !/^applicationframehost/i.test(fg.exe) ? [fg.exe] : []
        const extra = { match, ...(summary ? { summary } : {}) }
        const saved = action === 'write' ? skills.save({ app: name, content: text, ...extra }, skills.find(name)?.id) : skills.append(name, text, extra)
        return { text: `Skill for ${saved.app} saved (${saved.content.length} of ${SKILL_MAX_CHARS} characters).` }
      },
      presentCall: args => {
        const a = args as { action?: string; app?: string; macro?: string }
        const labels: Record<string, string> = { list: '列表', read: '读取', append: '记录', write: '重写', save_macro: '保存宏', list_macros: '宏列表', delete_macro: '删除宏' }
        const label = labels[a.action ?? ''] ?? ''
        const suffix = a.macro ?? a.app ?? ''
        return card(`应用技能 · ${label}${suffix ? ` · ${suffix}` : ''}`)
      },
    }))
  }

  tools.push(defineTool({
    name: 'list_granted_applications',
    description: 'List the apps you may control in this session.',
    parameters: {},
    output,
    isConcurrencySafe: () => true,
    async execute(_args, exec): Promise<Value> {
      const call = await host.context(exec)
      if (computer.settings().accessMode === 'allow-all') return { text: 'Access mode is "allow all": every app except DeepSeek Harness and blocked apps.' }
      const granted = computer.access.granted(call.session)
      return { text: granted.length ? `Granted: ${granted.join(', ')}` : 'Nothing granted yet; call request_access.' }
    },
    presentCall: () => card('已授权应用'),
  }))

  if (host.browser) tools.push(browserTool(host, host.browser))

  return tools
}

const BROWSER_ACTIONS = ['open', 'snapshot', 'click', 'type', 'key', 'scroll', 'select', 'navigate', 'read', 'screenshot', 'wait', 'dialog', 'show', 'tabs', 'close'] as const
type BrowserAction = typeof BROWSER_ACTIONS[number]

interface BrowserArgs {
  action: BrowserAction
  tab?: string
  url?: string
  element?: number
  coordinate?: number[]
  text?: string
  replace?: boolean
  submit?: boolean
  direction?: 'up' | 'down' | 'left' | 'right'
  amount?: number
  all?: boolean
  accept?: boolean
  visible?: boolean
  lane?: 'agent' | 'user'
  screenshot?: boolean
  duration?: number
  until?: string
  gone?: boolean
}

const BROWSER_LABEL: Record<BrowserAction, string> = {
  open: '打开网页', snapshot: '读取网页控件', click: '点击网页', type: '网页输入', key: '网页按键', scroll: '滚动网页', select: '网页选择',
  navigate: '网页跳转', read: '读取网页文字', screenshot: '网页截图', wait: '等待网页', dialog: '处理网页对话框', show: '展示网页', tabs: '网页标签', close: '关闭网页',
}

/** Web pages in background tabs, without the user's screen, pointer or keyboard. */
function browserTool(host: ToolHost, lanes: BrowserLanes): ToolDefinition {
  const { computer } = host
  /** The user's own browser holds their logins: in per-app mode it must be granted like any app. */
  const checkGrant = (call: CallContext, lane: LaneKind): void => {
    if (lane !== 'extension' || call.autoApprove) return
    const s = computer.settings()
    const exe = /edg/i.test(lanes.extensionProduct ?? '') ? 'msedge.exe' : 'chrome.exe'
    const reason = computer.access.denial(call.session, { exe, title: '' }, s.accessMode, s.blockedApps, 'work in')
    if (reason) throw new Error(`${reason} (the extension works in the user's own browser).`)
  }
  return defineTool({
    name: 'browser',
    description: 'Drive web pages in background or visible tabs (agent browser, or user browser via extension). Controls are numbered [n]. Use action "wait" (never shell sleep) for loading/streaming so the user can skip.',
    parameters: {
      action: { type: 'string', enum: [...BROWSER_ACTIONS], required: true },
      tab: { type: 'string', description: 'Tab id (t1...).' },
      url: { type: 'string', description: 'open/navigate URL (or back|forward|reload).' },
      element: { type: 'integer', description: 'Control [n].' },
      coordinate,
      text: { type: 'string', description: 'type text, key combo, or select option.' },
      replace: { type: 'boolean' },
      submit: { type: 'boolean', description: 'Press Enter after type.' },
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
      amount: { type: 'integer' },
      all: { type: 'boolean', description: 'Whole page snapshot.' },
      accept: { type: 'boolean' },
      visible: { type: 'boolean', description: 'open: true shows tab; show: false hides.' },
      lane: { type: 'string', enum: ['agent', 'user'] },
      screenshot: { type: 'boolean' },
      duration: { type: 'number', description: 'wait seconds (0.5–60, default 5).' },
      until: { type: 'string', description: 'wait text.' },
      gone: { type: 'boolean', description: 'wait until text disappears.' },
    },
    output,
    timeoutMs: 120_000,
    async execute(raw, exec): Promise<Value> {
      const call = await host.context(exec)
      if (computer.overlay.isControlStopped?.(call.agent)) throw new Error(CONTROL_STOPPED_MESSAGE)
      const args = raw as BrowserArgs
      const action = args.action
      await computer.overlay.begin(call.agent, BROWSER_LABEL[action] ?? '浏览器')
      await computer.overlay.yieldToUser(call.signal, false)
      const withShotOf = async (tab: Tab, text: string): Promise<Value> => {
        if (args.screenshot !== true && action !== 'screenshot') return { text }
        if (!call.vision) return { text: `${text}\n(The current model cannot view images; use snapshot / read.)` }
        const shot = await lanes.screenshot(tab)
        const ref = await host.saveImage(shot, 'page.jpg')
        return { text: `${text}\nPage screenshot ${shot.width}x${shot.height} attached (its pixels work as coordinate for click).`, image: toJson(ref) }
      }
      if (action === 'tabs') {
        const mine = lanes.list(call.session)
        return { text: mine.length ? mine.map(tab => `${tab.key} (${tab.lane === 'agent' ? 'agent browser' : 'your browser'}): "${tab.title.slice(0, 60)}" — ${tab.url.slice(0, 160)}`).join('\n') : 'No background tabs open.' }
      }
      if (action === 'open') {
        if (!args.url) throw new Error('open needs url.')
        const lane = lanes.pick(args.lane === 'user' ? 'extension' : args.lane === 'agent' ? 'agent' : undefined)
        checkGrant(call, lane)
        const tab = await lanes.open(call.session, args.url, lane, call.signal)
        let shown = ''
        if (args.visible === true) {
          const display = await computer.display()
          shown = `\n${await lanes.show(tab, true, display)}`
        }
        return withShotOf(tab, `Opened in ${args.visible === true ? 'visible' : 'background'} tab ${tab.key}.${shown}\n${capObservation(await lanes.report(tab, true))}`)
      }
      const tab = lanes.get(call.session, args.tab)
      checkGrant(call, tab.lane)
      if (!['wait', 'screenshot', 'snapshot', 'read'].includes(action)) computer.overlay.breakWaitChain?.()
      let done: string
      let controls = true
      switch (action) {
        case 'snapshot':
          return withShotOf(tab, capObservation(describeSnapshot(tab, await lanes.snapshot(tab, args.all === true), args.all === true ? 300 : 80)))
        case 'click': {
          const at = args.coordinate && args.coordinate.length === 2 ? { x: args.coordinate[0]!, y: args.coordinate[1]! } : {}
          done = await lanes.click(tab, { ...(args.element !== undefined ? { id: args.element } : {}), ...at }, { signal: call.signal })
          break
        }
        case 'type': {
          const text = args.text ?? ''
          const s = computer.settings()
          const watching = tab.visible === true && s.typingMode !== 'paste' && (s.workMode === 'collab' || s.workMode === 'efficient')
          const preview = text.length > 18 ? `“${text.slice(0, 18)}…”` : text ? `“${text}”` : ''
          computer.overlay.beginTyping?.(preview)
          try {
            done = await lanes.type(tab, text, {
              ...(args.element !== undefined ? { id: args.element } : {}),
              replace: args.replace === true,
              submit: args.submit === true,
              signal: call.signal,
              stream: watching,
              ...(watching ? { onProgress: (count, total) => computer.overlay.beginTyping?.(`${count}/${total} 字${preview ? ` · ${preview}` : ''}`) } : {}),
            })
          } finally {
            computer.overlay.endTyping?.()
          }
          break
        }
        case 'key':
          done = await lanes.keys(tab, args.text ?? '')
          break
        case 'scroll':
          done = await lanes.scroll(tab, args.direction ?? 'down', args.amount ?? 5, args.element)
          break
        case 'select':
          if (args.element === undefined || !args.text) throw new Error('select needs element and text (the option).')
          done = await lanes.select(tab, args.element, args.text)
          break
        case 'navigate':
          if (!args.url) throw new Error('navigate needs url (or back / forward / reload).')
          done = await lanes.navigate(tab, args.url, call.signal)
          break
        case 'dialog':
          done = await lanes.dialog(tab, args.accept !== false, args.text)
          break
        case 'read': {
          const page = await lanes.read(tab)
          return { text: capObservation(`Tab ${tab.key}: "${page.title.slice(0, 80)}" — ${page.url.slice(0, 200)}\n${page.text}`, OBSERVATION_MAX_CHARS, 400) }
        }
        case 'screenshot':
          return withShotOf(tab, `Tab ${tab.key}: "${tab.title.slice(0, 80)}" — ${tab.url.slice(0, 200)}`)
        case 'wait': {
          const WAIT_POLL_MS = 250, WAIT_SETTLE_MS = 1200, WAIT_UNCHANGED_MS = 2500, WAIT_USER_IDLE_MS = 1000, WAIT_READ_FAIL_MS = 5000
          const seconds = Math.min(60, Math.max(0.5, typeof args.duration === 'number' && Number.isFinite(args.duration) ? args.duration : 5))
          const deadline = Date.now() + seconds * 1000
          const needle = typeof args.until === 'string' && args.until.trim() !== '' ? args.until.trim().toLowerCase() : undefined
          const gone = args.gone === true
          const wait = computer.overlay.beginWait(call.signal, `tab:${tab.key}`)
          const sleepAbortable = (ms: number): Promise<void> => new Promise(resolve => {
            if (ms <= 0 || wait.signal.aborted) { resolve(); return }
            const timer = setTimeout(() => { wait.signal.removeEventListener('abort', onAbort); resolve() }, ms)
            const onAbort = () => { clearTimeout(timer); resolve() }
            wait.signal.addEventListener('abort', onAbort, { once: true })
          })
          const started = Date.now()
          // A tab that cannot be read (taken back by the user, closed, crashed) never
          // meets the condition: say so soon instead of spending the whole wait. A
          // reload (the user's F5) fails a few reads while the new page commits.
          let failingSince: number | undefined
          const readTab = async (fallback: WaitProbe): Promise<WaitProbe> => {
            try {
              const page = typeof lanes.probe === 'function' ? await lanes.probe(tab) : await lanes.read(tab)
              failingSince = undefined
              return page
            } catch (error) {
              failingSince ??= Date.now()
              if (Date.now() - failingSince >= WAIT_READ_FAIL_MS || /no longer shared|dialog is open|is gone:/i.test(String(error))) throw error
              return fallback
            }
          }
          let lastPage: WaitProbe
          try { lastPage = await readTab({ title: tab.title, url: tab.url, text: '' }) } catch (error) { wait.done(); throw error }
          let lastText = lastPage.text
          let lastMuts = lastPage.muts
          let changed = false
          let lastActivity = started
          let reason = ''
          // When the user last typed, clicked or scrolled in the page (page clock, as an age).
          const userIdle = (page: WaitProbe): boolean => !page.input || !page.now || page.now - page.input >= WAIT_USER_IDLE_MS
          try {
            await wait.ready
            while (Date.now() < deadline && !wait.signal.aborted) {
              if (needle) {
                const found = lastPage.text.toLowerCase().includes(needle)
                if (gone ? !found : found) {
                  reason = gone ? `"${args.until}" disappeared` : `found "${args.until}"`
                  break
                }
              }
              await sleepAbortable(Math.min(WAIT_POLL_MS, Math.max(0, deadline - Date.now())))
              if (wait.signal.aborted) break
              lastPage = await readTab(lastPage)
              const now = Date.now()
              if (needle) {
                const found = lastPage.text.toLowerCase().includes(needle)
                if (gone ? !found : found) {
                  reason = gone ? `"${args.until}" disappeared` : `found "${args.until}"`
                  break
                }
                continue
              }
              // Text or DOM changes are the page working; the user's own input holds the
              // wait too, so it hands back once they let go rather than mid-gesture.
              if (lastPage.text !== lastText || (lastPage.muts !== undefined && lastPage.muts !== lastMuts)) {
                if (lastPage.text !== lastText) changed = true
                lastText = lastPage.text
                lastMuts = lastPage.muts
                lastActivity = now
                continue
              }
              if (!userIdle(lastPage)) continue
              if (changed && now - lastActivity >= WAIT_SETTLE_MS && now - started >= 1200) {
                reason = 'page updated and settled'
                break
              }
              // Nothing moved since the wait began: the page was most likely done already
              // (a reply that finished before this call), so do not sit out the duration.
              if (!changed && now - lastActivity >= WAIT_UNCHANGED_MS) {
                reason = `the page has not changed for ${(WAIT_UNCHANGED_MS / 1000).toFixed(1)}s, so it is probably already done; check the text below, and wait again only if a reply has not started yet`
                break
              }
            }
            if (wait.controlStopped()) throw new Error(CONTROL_STOPPED_MESSAGE)
            if (call.signal.aborted) throw new Error('Cancelled.')
            if (wait.skipped()) {
              lastPage = await lanes.read(tab).catch(() => lastPage)
              reason = 'skipped early at user request'
            }
          } finally {
            wait.done()
          }
          const elapsed = ((Date.now() - started) / 1000).toFixed(1)
          const note = reason ? `Waited ${elapsed}s (${reason}).` : `Waited ${elapsed}s.`
          return withShotOf(tab, capObservation(`${note}\nTab ${tab.key}: "${lastPage.title.slice(0, 80)}" — ${lastPage.url.slice(0, 200)}\n${lastPage.text}`, OBSERVATION_MAX_CHARS, 400))
        }
        case 'show': {
          const display = await computer.display()
          done = await lanes.show(tab, args.visible !== false, display)
          controls = false
          break
        }
        case 'close':
          return { text: await lanes.close(tab) }
        default:
          throw new Error(`Unknown browser action: ${String(action)}`)
      }
      return withShotOf(tab, capObservation(`${done}\n${await lanes.report(tab, controls)}`))
    },
    presentCall: args => card(`浏览器 · ${BROWSER_LABEL[(args as BrowserArgs).action] ?? ''}${(args as BrowserArgs).url ? ` ${(args as BrowserArgs).url}` : ''}`),
  })
}
