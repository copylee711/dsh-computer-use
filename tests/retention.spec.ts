import { describe, expect, it } from 'vitest'
import { offloadOldScreenshots, planOffload, type RetentionSession } from '../src/retention.js'

type Block = { type: string; text?: string; offloaded?: true; attachment?: { attachmentId: string; name?: string } }
const img = (id: string, name = 'screenshot.jpg'): Block => ({ type: 'image', attachment: { attachmentId: `sha256:${id}`, name } })

function fakeSession(events: Record<number, { type: string; content: Block[] }>): RetentionSession & { appended: unknown[] } {
  const offloaded = new Set<string>()
  const appended: unknown[] = []
  return {
    appended,
    surface: { nodes: Object.keys(events).map(Number) },
    eventAt: seq => ({ type: events[seq]!.type, data: events[seq]!.type === 'tool/result' ? { message: { content: events[seq]!.content } } : { content: events[seq]!.content }, seq } as never),
    deriveEventMessage: event => {
      const seq = (event as unknown as { seq: number }).seq
      let i = 0
      return { content: events[seq]!.content.map(b => b.type === 'image' ? (offloaded.has(`${seq}:${i++}`) ? { ...b, offloaded: true as const } : b) : b) }
    },
    append(type, data) {
      appended.push({ type, data })
      for (const t of (data as { targets: { seq: number; imageIndexes: number[] }[] }).targets) for (const i of t.imageIndexes) offloaded.add(`${t.seq}:${i}`)
    },
  }
}

describe('screenshot retention', () => {
  it('offloads all but the newest `keep` of our screenshots, never user or other images', () => {
    const s = fakeSession({
      1: { type: 'user/message', content: [img('u'.repeat(64), 'photo.png')] },
      2: { type: 'tool/result', content: [{ type: 'text', text: 'a' }, img('a'.repeat(64))] },
      3: { type: 'tool/result', content: [img('x'.repeat(64), 'chart.png'), img('b'.repeat(64))] },
      4: { type: 'tool/result', content: [img('c'.repeat(64))] },
      5: { type: 'tool/result', content: [img('d'.repeat(64))] },
    })
    const ids = offloadOldScreenshots(s, 2)
    expect(ids).toEqual([`sha256:${'a'.repeat(64)}`, `sha256:${'b'.repeat(64)}`])
    expect(s.appended).toEqual([{ type: 'image/offload', data: { targets: [{ seq: 2, imageIndexes: [0] }, { seq: 3, imageIndexes: [1] }] } }])
    // Nothing more to do on the next step; a new screenshot pushes out the next oldest.
    expect(offloadOldScreenshots(s, 2)).toEqual([])
    expect(planOffload(s, 1).targets).toEqual([{ seq: 4, imageIndexes: [0] }])
  })

  it('does nothing with keep 0 or a host session without the needed API', () => {
    const s = fakeSession({ 2: { type: 'tool/result', content: [img('a'.repeat(64))] }, 3: { type: 'tool/result', content: [img('b'.repeat(64))] } })
    expect(offloadOldScreenshots(s, 0)).toEqual([])
    expect(offloadOldScreenshots({ append: () => {} }, 1)).toEqual([])
    expect(offloadOldScreenshots(undefined, 1)).toEqual([])
  })

  it('swallows a host that rejects the event', () => {
    const s = fakeSession({ 2: { type: 'tool/result', content: [img('a'.repeat(64))] }, 3: { type: 'tool/result', content: [img('b'.repeat(64))] } })
    s.append = () => { throw new Error('unknown event type') }
    const logs: string[] = []
    expect(offloadOldScreenshots(s, 1, m => logs.push(m))).toEqual([])
    expect(logs[0]).toMatch(/offload skipped/)
  })
})
