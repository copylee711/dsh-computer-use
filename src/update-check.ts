/**
 * Concurrent plugin update check probing both npmjs and npmmirror so users in
 * mainland China and overseas both get fast, reliable latest-version feedback.
 */

export interface UpdateCheckResult {
  current: string
  latest?: string
  hasUpdate: boolean
  source?: 'npmjs' | 'npmmirror'
  error?: string
}

const REGISTRIES: ReadonlyArray<{ name: 'npmjs' | 'npmmirror'; url: string }> = [
  { name: 'npmjs', url: 'https://registry.npmjs.org/@copylee%2fdsh-computer-use/latest' },
  { name: 'npmmirror', url: 'https://registry.npmmirror.com/@copylee%2fdsh-computer-use/latest' },
]

/** Compare two semver strings (major.minor.patch); returns >0 when `a > b`. */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string): [number, number, number] => {
    const clean = v.trim().replace(/^v/i, '').split('-')[0] ?? ''
    const parts = clean.split('.').map(n => Number.parseInt(n, 10))
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0]
  }
  const [a1, a2, a3] = parse(a)
  const [b1, b2, b3] = parse(b)
  if (a1 !== b1) return a1 - b1
  if (a2 !== b2) return a2 - b2
  return a3 - b3
}

/** Race npmjs & npmmirror concurrently and return the highest valid version found. */
export async function checkForUpdate(
  current: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 4500,
): Promise<UpdateCheckResult> {
  const results = await Promise.allSettled(
    REGISTRIES.map(async reg => {
      const res = await fetchImpl(reg.url, {
        headers: { accept: 'application/json', 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) throw new Error(`${reg.name}: HTTP ${res.status}`)
      const body = await res.json() as { version?: unknown }
      if (typeof body.version !== 'string' || !/^\d+\.\d+\.\d+/.test(body.version)) {
        throw new Error(`${reg.name}: invalid version`)
      }
      return { source: reg.name, version: body.version }
    }),
  )

  let best: { source: 'npmjs' | 'npmmirror'; version: string } | undefined
  for (const item of results) {
    if (item.status !== 'fulfilled') continue
    if (!best || compareSemver(item.value.version, best.version) > 0) best = item.value
  }
  if (!best) {
    return { current, hasUpdate: false, error: '无法连接 npmjs 或 npmmirror 检测更新' }
  }
  return {
    current,
    latest: best.version,
    hasUpdate: compareSemver(best.version, current) > 0,
    source: best.source,
  }
}
