// DeepSeek Harness computer use: lets the DSH plugin work in background tabs
// of this browser over the DevTools protocol (chrome.debugger), through the
// plugin's native-messaging host.
//
// The plugin speaks a small slice of the browser-level protocol (flattened
// sessions); Target.* is answered here with chrome.tabs, tab-level commands go
// to the tab through chrome.debugger. Only tabs the agent opened (and tabs
// those opened, and tabs the user shared from the popup) can be attached:
// the user's other tabs stay out of reach. A tab is detached again after a
// quiet minute, so the browser's "debugging" bar shows only while DSH works.
const HOST = 'com.copylee.dsh_computer_use'
const IDLE_DETACH_MS = 60_000
const GROUP_TITLE = 'DeepSeek'

/** Tab-level methods the plugin may send: page reading and synthetic input, nothing about cookies, storage or the network. */
const ALLOWED = [
  /^Page\.(enable|getFrameTree|createIsolatedWorld|getLayoutMetrics|captureScreenshot|navigate|reload|handleJavaScriptDialog|bringToFront)$/,
  /^Runtime\.(evaluate|enable)$/,
  /^Input\.(dispatchMouseEvent|dispatchKeyEvent|insertText)$/,
  /^Emulation\.setFocusEmulationEnabled$/,
]

let port = null
let state = 'off'
let retry = null
const attached = new Map() // tabId -> last use (ms)
const owned = new Set()    // tabs the agent may use

const product = () => {
  const version = /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? ''
  return `${/Edg\//.test(navigator.userAgent) ? 'Edge' : 'Chrome'}/${version}`
}
const targetId = tabId => `tab-${tabId}`
const tabOf = id => {
  const m = /^tab-(\d+)$/.exec(String(id ?? ''))
  if (!m) throw new Error('Unknown target')
  return Number(m[1])
}

async function loadOwned() {
  const { owned: list = [] } = await chrome.storage.session.get('owned').catch(() => ({}))
  const open = new Set((await chrome.tabs.query({})).map(tab => tab.id))
  for (const id of list) if (open.has(id)) owned.add(id)
}
const saveOwned = () => chrome.storage.session.set({ owned: [...owned] }).catch(() => {})
const ready = loadOwned().catch(() => {})

function setState(next) {
  state = next
  chrome.action.setBadgeText({ text: next === 'connected' ? '' : '!' }).catch(() => {})
  chrome.action.setBadgeBackgroundColor({ color: '#9aa0a6' }).catch(() => {})
  chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {})
}

const post = message => { try { port?.postMessage(message) } catch { /* reconnecting */ } }

function connect() {
  clearTimeout(retry)
  try {
    port = chrome.runtime.connectNative(HOST)
  } catch {
    setState('off')
    retry = setTimeout(connect, 10_000)
    return
  }
  setState('waiting')
  port.onMessage.addListener(message => { handle(message).catch(() => {}) })
  port.onDisconnect.addListener(() => {
    // Read it so Chrome does not log "Unchecked runtime.lastError" when the host is missing or quits.
    void chrome.runtime.lastError
    port = null
    setState('off')
    for (const tabId of attached.keys()) chrome.debugger.detach({ tabId }).catch(() => {})
    attached.clear()
    retry = setTimeout(connect, 10_000)
  })
  port.postMessage({ type: 'extension-hello', product: product(), version: chrome.runtime.getManifest().version })
}

async function group(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId)
    const groups = await chrome.tabGroups.query({ windowId: tab.windowId, title: GROUP_TITLE })
    const groupId = await chrome.tabs.group({ tabIds: [tabId], ...(groups[0] ? { groupId: groups[0].id } : { createProperties: { windowId: tab.windowId } }) })
    if (!groups[0]) await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: 'orange', collapsed: true })
  } catch { /* tab groups are a nicety */ }
}

async function attach(tabId) {
  if (!owned.has(tabId)) throw new Error('This tab was not opened by DeepSeek Harness or shared with it.')
  if (!attached.has(tabId)) {
    const tab = await chrome.tabs.get(tabId)
    if (tab.incognito || !/^(https?|file):/.test(tab.url || tab.pendingUrl || 'about:blank') && !/^about:blank/.test(tab.url || tab.pendingUrl || '')) {
      throw new Error('DeepSeek Harness only works in web pages.')
    }
    await chrome.debugger.attach({ tabId }, '1.3')
  }
  attached.set(tabId, Date.now())
}

async function command(method, params, sessionId) {
  await ready
  switch (method) {
    case 'Browser.getVersion':
      return { product: product() }
    case 'Target.setDiscoverTargets':
      return {}
    case 'Target.createTarget': {
      const tab = await chrome.tabs.create({ url: params.url || 'about:blank', active: false })
      owned.add(tab.id)
      saveOwned()
      group(tab.id)
      return { targetId: targetId(tab.id) }
    }
    case 'Target.attachToTarget': {
      const tabId = tabOf(params.targetId)
      await attach(tabId)
      return { sessionId: targetId(tabId) }
    }
    case 'Target.closeTarget': {
      const tabId = tabOf(params.targetId)
      if (!owned.has(tabId)) throw new Error('Not a DeepSeek Harness tab.')
      await chrome.tabs.remove(tabId)
      return { success: true }
    }
    case 'DSH.showTab': {
      const tabId = tabOf(params.targetId)
      if (!owned.has(tabId)) throw new Error('Not a DeepSeek Harness tab.')
      if (params.visible !== false) {
        const tab = await chrome.tabs.update(tabId, { active: true })
        await chrome.windows.update(tab.windowId, { focused: true })
      }
      return {}
    }
  }
  if (!sessionId) throw new Error(`${method} is not available here.`)
  if (!ALLOWED.some(re => re.test(method))) throw new Error(`${method} is not allowed by the extension.`)
  const tabId = tabOf(sessionId)
  await attach(tabId)
  return chrome.debugger.sendCommand({ tabId }, method, params ?? {})
}

async function handle(message) {
  if (message?.type === 'state') { setState(message.state); return }
  if (typeof message?.id !== 'number') return
  try {
    const result = await command(message.method, message.params ?? {}, message.sessionId)
    post({ id: message.id, result: result ?? {} })
  } catch (error) {
    post({ id: message.id, error: { message: String(error?.message ?? error) } })
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined || !owned.has(source.tabId)) return
  attached.set(source.tabId, Date.now())
  post({ method, params: params ?? {}, sessionId: targetId(source.tabId) })
})

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return
  attached.delete(source.tabId)
  // Cancel on the browser's debugging bar: the user took the tab back.
  if (reason === 'canceled_by_user') { owned.delete(source.tabId); saveOwned() }
  post({ method: 'Target.detachedFromTarget', params: { sessionId: targetId(source.tabId) } })
})

chrome.tabs.onCreated.addListener(tab => {
  if (tab.openerTabId === undefined || !owned.has(tab.openerTabId)) return
  owned.add(tab.id)
  saveOwned()
  post({ method: 'Target.targetCreated', params: { targetInfo: { targetId: targetId(tab.id), type: 'page', openerId: targetId(tab.openerTabId), url: tab.pendingUrl || tab.url || '', title: tab.title || '' } } })
})

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (!owned.has(tabId) || (change.url === undefined && change.title === undefined)) return
  post({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: targetId(tabId), type: 'page', url: tab.url || '', title: tab.title || '' } } })
})

chrome.tabs.onRemoved.addListener(tabId => {
  attached.delete(tabId)
  if (!owned.delete(tabId)) return
  saveOwned()
  post({ method: 'Target.targetDestroyed', params: { targetId: targetId(tabId) } })
})

// Let go of tabs DSH has not used for a while, so the debugging bar goes away.
setInterval(() => {
  const now = Date.now()
  for (const [tabId, last] of attached) {
    if (now - last < IDLE_DETACH_MS) continue
    attached.delete(tabId)
    chrome.debugger.detach({ tabId }).catch(() => {})
    post({ method: 'Target.detachedFromTarget', params: { sessionId: targetId(tabId) } })
  }
}, 15_000)

// The popup: connection state, and sharing the current tab with DSH.
chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message?.type === 'status') {
    chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => reply({ state, shared: tab ? owned.has(tab.id) : false, url: tab?.url ?? '' }))
    return true
  }
  if (message?.type === 'share') {
    chrome.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
      if (!tab || !/^(https?|file):/.test(tab.url || '')) { reply({ ok: false, error: '只能共享网页标签页' }); return }
      if (message.share === false) {
        owned.delete(tab.id)
        if (attached.delete(tab.id)) await chrome.debugger.detach({ tabId: tab.id }).catch(() => {})
        post({ method: 'Target.targetDestroyed', params: { targetId: targetId(tab.id) } })
      } else {
        owned.add(tab.id)
        post({ method: 'DSH.tabShared', params: { targetInfo: { targetId: targetId(tab.id), type: 'page', url: tab.url || '', title: tab.title || '' } } })
      }
      saveOwned()
      reply({ ok: true })
    })
    return true
  }
  if (message?.type === 'reconnect') { if (!port) connect(); reply({ ok: true }); return false }
  return false
})

// A sleeping service worker loses its timers: an alarm wakes it to reconnect when the host went away.
chrome.alarms.create('reconnect', { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'reconnect' && !port) connect() })
chrome.runtime.onStartup.addListener(() => { if (!port) connect() })
connect()
