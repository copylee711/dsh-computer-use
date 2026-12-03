const LABELS = {
  connected: '已连接 DeepSeek Harness',
  waiting: '等待 DeepSeek Harness 启动…',
  off: '未连接：请在 DeepSeek Harness 的电脑控制设置里点「安装浏览器扩展」',
}
const button = document.getElementById('share')
let shared = false

async function refresh() {
  const status = await chrome.runtime.sendMessage({ type: 'status' }).catch(() => null)
  const state = status?.state ?? 'off'
  document.getElementById('state').className = `state ${state}`
  document.getElementById('label').textContent = LABELS[state] ?? state
  shared = status?.shared === true
  const web = /^(https?|file):/.test(status?.url ?? '')
  button.disabled = state !== 'connected' || !web
  button.textContent = shared ? '不再让 AI 使用当前标签页' : '让 AI 使用当前标签页'
  button.className = shared ? 'secondary' : ''
  if (state === 'off') chrome.runtime.sendMessage({ type: 'reconnect' }).catch(() => {})
}

button.addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'share', share: !shared }).catch(error => ({ ok: false, error: String(error) }))
  document.getElementById('err').textContent = res?.ok ? '' : (res?.error ?? '')
  refresh()
})

chrome.runtime.onMessage.addListener(message => { if (message?.type === 'changed') refresh() })
refresh()
