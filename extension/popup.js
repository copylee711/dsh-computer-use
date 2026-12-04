const LABELS = {
  connected: '已连接 DeepSeek Harness',
  waiting: '等待 DeepSeek Harness 启动…',
  off: '未连接：请在 DeepSeek Harness 的电脑控制设置里点「安装浏览器扩展」',
}
const button = document.getElementById('share')
const shareAllBtn = document.getElementById('share-all')
const allowAllToggle = document.getElementById('allow-all')
const descEl = document.getElementById('desc')
const hintEl = document.getElementById('hint')
const errEl = document.getElementById('err')
let shared = false

async function refresh() {
  const status = await chrome.runtime.sendMessage({ type: 'status' }).catch(() => null)
  const state = status?.state ?? 'off'
  document.getElementById('state').className = `state ${state}`
  document.getElementById('label').textContent = LABELS[state] ?? state
  shared = status?.shared === true
  const allowAll = status?.allowAllTabs === true
  const total = Number(status?.totalShareable ?? 0)
  const sharedCount = Number(status?.sharedCount ?? 0)
  const web = /^(https?|file):/.test(status?.url ?? '')

  allowAllToggle.checked = allowAll
  descEl.textContent = allowAll
    ? `已开启默认访问：AI 可直接使用全部普通网页（当前 ${sharedCount}/${total} 个标签页，不含无痕与浏览器内部页）。`
    : 'AI 只能用它自己打开的标签页（在「DSH」标签组里），以及你在这里共享的标签页。'

  button.disabled = state !== 'connected' || !web
  button.textContent = shared ? '不再让 AI 使用当前标签页' : '让 AI 使用当前标签页'
  button.className = shared ? 'secondary' : ''

  const allAlreadyShared = total > 0 && sharedCount >= total
  shareAllBtn.disabled = state !== 'connected' || total === 0
  shareAllBtn.textContent = allAlreadyShared
    ? `已允许访问全部已打开标签页 (${sharedCount}/${total})`
    : `允许 AI 访问所有已打开标签页 (${sharedCount}/${total})`

  if (state === 'off') chrome.runtime.sendMessage({ type: 'reconnect' }).catch(() => {})
}

button.addEventListener('click', async () => {
  hintEl.textContent = ''
  const res = await chrome.runtime.sendMessage({ type: 'share', share: !shared }).catch(error => ({ ok: false, error: String(error) }))
  errEl.textContent = res?.ok ? '' : (res?.error ?? '')
  refresh()
})

shareAllBtn.addEventListener('click', async () => {
  errEl.textContent = ''
  const res = await chrome.runtime.sendMessage({ type: 'share_all' }).catch(error => ({ ok: false, error: String(error) }))
  if (res?.ok) {
    hintEl.textContent = res.added > 0
      ? `已新授权 ${res.added} 个标签页（共 ${res.total} 个可用）`
      : `当前全部 ${res.total} 个网页标签页均已授权`
  } else {
    errEl.textContent = res?.error ?? ''
  }
  refresh()
})

allowAllToggle.addEventListener('change', async () => {
  errEl.textContent = ''
  const allow = allowAllToggle.checked
  const res = await chrome.runtime.sendMessage({ type: 'set_allow_all', allow }).catch(error => ({ ok: false, error: String(error) }))
  if (res?.ok) {
    hintEl.textContent = allow
      ? `已开启默认允许访问（已同步 ${res.total ?? 0} 个标签页）`
      : '已关闭默认允许，恢复按需授权'
  } else {
    errEl.textContent = res?.error ?? ''
  }
  refresh()
})

chrome.runtime.onMessage.addListener(message => { if (message?.type === 'changed') refresh() })
refresh()
