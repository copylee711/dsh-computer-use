/**
 * Screenshot retention inside a conversation.
 *
 * DeepSeek Harness resends every image still in the history with each model
 * request (up to its per-request budget), so a long computer-use task pays for
 * dozens of stale screenshots on every step, and none of their files can ever
 * be deleted. The Host's own image offload (`@deepseek-ai/dsh-compaction-image-offload`)
 * only kicks in once a request is rejected as over budget.
 *
 * Before each step this plugin records the same durable `image/offload`
 * decision for its own screenshots older than the newest `keep`: the model
 * then sees a one-line placeholder in their place, provider caching restarts
 * only at that (recent) point, and the screenshot files are no longer read
 * for requests, so `ScreenshotCache` may delete them. User images and images
 * from other tools are never touched.
 */

/** The attachment name every screenshot of this plugin carries. */
export const SCREENSHOT_NAME = 'screenshot.jpg'

interface BlockLike {
  type?: unknown
  offloaded?: unknown
  attachment?: { attachmentId?: unknown; name?: unknown }
}

interface EventLike { type?: unknown; data?: unknown }

/** The parts of a Host Session this module uses (all optional: older hosts lack some). */
export interface RetentionSession {
  surface?: { nodes?: Iterable<number> }
  eventAt?(seq: number): EventLike
  deriveEventMessage?(event: EventLike): { content?: readonly BlockLike[] }
  append?(type: string, data: unknown): unknown
}

export interface OffloadTarget { seq: number; imageIndexes: number[] }

interface Occurrence { seq: number; index: number; attachmentId: string }

/** Raw content of a tool result event, read without deriving (cheap pre-filter). */
function rawContent(event: EventLike): readonly BlockLike[] | undefined {
  const message = (event.data as { message?: { content?: unknown } } | undefined)?.message
  return Array.isArray(message?.content) ? message.content as BlockLike[] : undefined
}

function isOurs(block: BlockLike): boolean {
  return block.type === 'image' && block.attachment?.name === SCREENSHOT_NAME && typeof block.attachment.attachmentId === 'string'
}

/**
 * The image/offload targets that leave only the newest `keep` of this plugin's
 * retained screenshots. Image indexes count every top-level image block of the
 * message, offloaded ones included, exactly as the Host's projection does.
 */
export function planOffload(session: RetentionSession, keep: number): { targets: OffloadTarget[]; attachmentIds: string[] } {
  const none = { targets: [], attachmentIds: [] }
  if (keep <= 0 || typeof session.eventAt !== 'function' || typeof session.deriveEventMessage !== 'function') return none
  const nodes = session.surface?.nodes
  if (nodes === undefined) return none
  const retained: Occurrence[] = []
  for (const seq of nodes) {
    let event: EventLike
    try { event = session.eventAt(seq) } catch { continue }
    if (event?.type !== 'tool/result') continue
    const raw = rawContent(event)
    if (!raw?.some(isOurs)) continue
    let content: readonly BlockLike[] | undefined
    try { content = session.deriveEventMessage(event).content } catch { continue }
    if (!Array.isArray(content)) continue
    let index = 0
    for (const block of content) {
      if (block?.type !== 'image') continue
      if (block.offloaded !== true && isOurs(block)) retained.push({ seq, index, attachmentId: String(block.attachment!.attachmentId) })
      index++
    }
  }
  const drop = retained.slice(0, Math.max(0, retained.length - keep))
  if (drop.length === 0) return none
  const bySeq = new Map<number, number[]>()
  for (const item of drop) {
    let list = bySeq.get(item.seq)
    if (!list) bySeq.set(item.seq, list = [])
    list.push(item.index)
  }
  const targets = [...bySeq].map(([seq, imageIndexes]) => ({ seq, imageIndexes: imageIndexes.sort((a, b) => a - b) }))
  return { targets, attachmentIds: drop.map(item => item.attachmentId) }
}

/**
 * Offload this plugin's screenshots older than the newest `keep` in `session`.
 * Returns the attachment ids offloaded (empty when nothing changed). Never throws.
 */
export function offloadOldScreenshots(session: RetentionSession | undefined, keep: number, log: (message: string) => void = () => {}): string[] {
  if (!session || typeof session.append !== 'function') return []
  try {
    const plan = planOffload(session, keep)
    if (plan.targets.length === 0) return []
    session.append('image/offload', { targets: plan.targets })
    return plan.attachmentIds
  } catch (error) {
    // An older host without the image/offload projection rejects the event: keep the images.
    log(`screenshot offload skipped: ${String(error)}`)
    return []
  }
}
