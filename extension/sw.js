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
const GROUP_TITLE = 'DSH'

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
let allowAllTabs = false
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
const isShareable = tab => Boolean(tab && typeof tab.id === 'number' && !tab.incognito && /^(https?|file):/.test(tab.url || tab.pendingUrl || ''))

function emitTabShared(tab) {
  post({ method: 'DSH.tabShared', params: { targetInfo: { targetId: targetId(tab.id), type: 'page', url: tab.url || tab.pendingUrl || '', title: tab.title || '' } } })
}

async function loadState() {
  const [{ owned: list = [] }, { allowAllTabs: savedAllow = false }] = await Promise.all([
    chrome.storage.session.get('owned').catch(() => ({})),
    chrome.storage.local.get('allowAllTabs').catch(() => ({})),
  ])
  allowAllTabs = savedAllow === true
  const tabs = await chrome.tabs.query({}).catch(() => [])
  const open = new Set(tabs.map(tab => tab.id))
  for (const id of list) if (open.has(id)) owned.add(id)
  if (allowAllTabs) {
    for (const tab of tabs) if (isShareable(tab)) owned.add(tab.id)
    saveOwned()
  }
}
const saveOwned = () => chrome.storage.session.set({ owned: [...owned] }).catch(() => {})
const ready = loadState().catch(() => {})

async function shareAllOpenTabs() {
  await ready
  const tabs = await chrome.tabs.query({})
  let added = 0
  let total = 0
  for (const tab of tabs) {
    if (!isShareable(tab)) continue
    total++
    if (!owned.has(tab.id)) {
      owned.add(tab.id)
      added++
    }
    emitTabShared(tab)
  }
  saveOwned()
  return { added, total }
}

async function syncOwnedToHost() {
  await ready
  const tabs = await chrome.tabs.query({}).catch(() => [])
  let changed = false
  for (const tab of tabs) {
    if (!isShareable(tab)) continue
    if (allowAllTabs && !owned.has(tab.id)) {
      owned.add(tab.id)
      changed = true
    }
    if (owned.has(tab.id)) emitTabShared(tab)
  }
  if (changed) saveOwned()
}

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
    await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: 'orange', collapsed: false })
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
      void syncOwnedToHost()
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
        if (typeof tab.groupId === 'number' && tab.groupId >= 0) {
          await chrome.tabGroups.update(tab.groupId, { collapsed: false }).catch(() => {})
        }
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

/**
 * The plugin keeps the unpacked files in step with its version; Chrome only
 * reads them again on reload. Reload once per version the plugin asks for
 * (remembered, so a folder that never changes cannot make it loop).
 */
async function reloadFor(version) {
  if (typeof version !== 'string' || version === chrome.runtime.getManifest().version) return
  const { reloadedFor } = await chrome.storage.local.get('reloadedFor').catch(() => ({}))
  if (reloadedFor === version) return
  await chrome.storage.local.set({ reloadedFor: version }).catch(() => {})
  chrome.runtime.reload()
}

async function handle(message) {
  if (message?.type === 'expected-version') { await reloadFor(message.version); return }
  if (message?.type === 'state') {
    setState(message.state)
    if (message.state === 'connected') void syncOwnedToHost()
    return
  }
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

chrome.debugger.onDetach.addListener((source, _reason) => {
  if (source.tabId === undefined) return
  attached.delete(source.tabId)
  // Closing the browser's "started debugging" bar (canceled_by_user) only dismisses
  // the bar: the tab stays shared and is attached again on the next command.
  // Taking a tab back is "stop sharing" in the popup, or closing the tab.
  post({ method: 'Target.detachedFromTarget', params: { sessionId: targetId(source.tabId) } })
})

chrome.tabs.onCreated.addListener(tab => {
  if (tab.openerTabId !== undefined && owned.has(tab.openerTabId)) {
    owned.add(tab.id)
    saveOwned()
    post({ method: 'Target.targetCreated', params: { targetInfo: { targetId: targetId(tab.id), type: 'page', openerId: targetId(tab.openerTabId), url: tab.pendingUrl || tab.url || '', title: tab.title || '' } } })
    return
  }
  if (allowAllTabs && isShareable(tab) && !owned.has(tab.id)) {
    owned.add(tab.id)
    saveOwned()
    emitTabShared(tab)
  }
})

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (allowAllTabs && !owned.has(tabId) && isShareable(tab)) {
    owned.add(tabId)
    saveOwned()
    emitTabShared(tab)
    return
  }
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

// The popup: connection state, sharing tabs with DSH, and the default allow-all toggle.
chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message?.type === 'status') {
    ready.then(async () => {
      const [[active], allTabs] = await Promise.all([
        chrome.tabs.query({ active: true, currentWindow: true }),
        chrome.tabs.query({}),
      ])
      const shareable = allTabs.filter(isShareable)
      const sharedCount = shareable.filter(tab => owned.has(tab.id)).length
      reply({
        state,
        shared: active ? owned.has(active.id) : false,
        url: active?.url ?? '',
        allowAllTabs,
        totalShareable: shareable.length,
        sharedCount,
      })
    })
    return true
  }
  if (message?.type === 'share') {
    ready.then(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
      if (!tab || !isShareable(tab)) { reply({ ok: false, error: '只能共享网页标签页' }); return }
      if (message.share === false) {
        owned.delete(tab.id)
        if (attached.delete(tab.id)) await chrome.debugger.detach({ tabId: tab.id }).catch(() => {})
        post({ method: 'Target.targetDestroyed', params: { targetId: targetId(tab.id) } })
      } else {
        owned.add(tab.id)
        emitTabShared(tab)
      }
      saveOwned()
      reply({ ok: true })
    })
    return true
  }
  if (message?.type === 'share_all') {
    shareAllOpenTabs()
      .then(res => reply({ ok: true, ...res }))
      .catch(error => reply({ ok: false, error: String(error?.message ?? error) }))
    return true
  }
  if (message?.type === 'set_allow_all') {
    ready.then(async () => {
      allowAllTabs = message.allow === true
      await chrome.storage.local.set({ allowAllTabs }).catch(() => {})
      if (allowAllTabs) {
        const res = await shareAllOpenTabs()
        reply({ ok: true, allowAllTabs, ...res })
      } else {
        reply({ ok: true, allowAllTabs })
      }
    }).catch(error => reply({ ok: false, error: String(error?.message ?? error) }))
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
