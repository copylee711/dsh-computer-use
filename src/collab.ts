/**
 * Collaboration on the screen itself:
 * - sketch: the user circles things on an ink layer and adds a note; the agent
 *   gets a screenshot with the strokes painted in, each stroke's box in that
 *   screenshot's coordinates, and the text inside it.
 * - show_user: the agent circles something for the user with a short note and,
 *   if the step is the user's (a password, a choice, a CAPTCHA), waits for them.
 */

/** What the helper sends when the user presses 发送 on the ink layer. */
export interface Sketch {
  note: string
  /** Each stroke as flat [x, y, x, y, ...] physical screen pixels. */
  strokes: number[][]
  /** Indices of strokes drawn with the no-go pen: areas the agent must not touch this turn. */
  noGo?: number[]
}

export interface SketchCircle {
  /** [x1, y1, x2, y2] in the attached screenshot's pixels. */
  box: [number, number, number, number]
  /** A single tap rather than a drawn shape. */
  dot: boolean
  /** Not on the display the screenshot shows. */
  offscreen: boolean
  /** Text read inside the box (UIA-free: Windows OCR), when any. */
  text: string
}

const MAX_STROKES = 12
const MAX_POINTS = 4000

export function parseSketch(data: Record<string, unknown> | undefined): Sketch | undefined {
  if (!data) return undefined
  const note = typeof data.note === 'string' ? data.note.trim().slice(0, 2000) : ''
  const strokes: number[][] = []
  if (Array.isArray(data.strokes)) {
    for (const raw of data.strokes.slice(0, MAX_STROKES)) {
      if (!Array.isArray(raw)) continue
      const flat = raw.slice(0, MAX_POINTS * 2).map(Number)
      if (flat.length < 2 || flat.some(n => !Number.isFinite(n))) continue
      strokes.push(flat.length % 2 === 0 ? flat : flat.slice(0, -1))
    }
  }
  if (note === '' && strokes.length === 0) return undefined
  const noGo = Array.isArray(data.nogo)
    ? [...new Set(data.nogo.map(Number).filter(i => Number.isInteger(i) && i >= 0 && i < strokes.length))]
    : []
  return noGo.length > 0 ? { note, strokes, noGo } : { note, strokes }
}

/** Physical bounding box of one flat stroke. */
export function strokeBounds(flat: readonly number[]): { x: number; y: number; width: number; height: number } {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const x = flat[i]!, y = flat[i + 1]!
    if (x < x1) x1 = x
    if (y < y1) y1 = y
    if (x > x2) x2 = x
    if (y > y2) y2 = y
  }
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 }
}

/** The card's one-line summary of what the user sent. */
export function sketchStep(sketch: Sketch): string {
  const zones = sketch.noGo?.length ?? 0
  const marks = sketch.strokes.length - zones
  const parts: string[] = []
  if (marks > 0) parts.push(`圈了 ${marks} 处`)
  if (zones > 0) parts.push(`划了 ${zones} 个禁区`)
  const what = parts.length > 0 ? `你${parts.join('、')}` : '你'
  return sketch.note ? `${what}：${sketch.note}` : what
}

/** The steering message the agent reads (an image block follows it when the model has vision). */
export function sketchMessage(sketch: Sketch, circles: readonly SketchCircle[], vision: boolean, size?: { width: number; height: number }): string {
  const lines: string[] = []
  const noGo = new Set(sketch.noGo ?? [])
  if (circles.length > 0) {
    const zones = circles.filter((_, i) => noGo.has(i)).length
    const marks = circles.length - zones
    const parts: string[] = []
    if (marks > 0) parts.push(`${marks} orange numbered mark${marks > 1 ? 's' : ''}`)
    if (zones > 0) parts.push(`${zones} red no-go zone${zones > 1 ? 's' : ''}`)
    lines.push(`[On-screen feedback] The user paused computer use and drew ${parts.join(' and ')} on the screen to show you something.`)
  } else {
    lines.push('[On-screen feedback] The user paused computer use to tell you something.')
  }
  lines.push(sketch.note ? `Their note: "${sketch.note}"` : 'They wrote no note: the marked area is what they want you to look at or act on next.')
  for (const [index, c] of circles.entries()) {
    if (noGo.has(index)) {
      const where = c.offscreen ? 'on another display' : `[${c.box.join(', ')}]`
      lines.push(`- Mark ${index + 1} (red, NO-GO zone): ${where}${c.text ? `; text inside: "${c.text}"` : ''}. Do not click, type or scroll there for the rest of this turn (such actions are blocked).`)
      continue
    }
    const kind = c.dot ? 'tap at' : 'circle around'
    const where = c.offscreen
      ? 'on another display (switch_display to see it)'
      : c.dot
        ? `[${Math.round((c.box[0] + c.box[2]) / 2)}, ${Math.round((c.box[1] + c.box[3]) / 2)}]`
        : `[${c.box.join(', ')}]`
    const text = c.text ? `; text inside: "${c.text}"` : ''
    lines.push(`- Mark ${index + 1}: ${kind} ${where}${text}`)
  }
  if (circles.length > 0) {
    lines.push(vision && size
      ? `The attached ${size.width}x${size.height} screenshot (with their marks painted in) is now your latest screenshot: its pixel coordinates are valid for your next actions. Marks are not on the real screen.`
      : 'Coordinates are pixels of your screenshot space; take a screenshot before clicking if you need to see the area.')
  }
  lines.push('Follow this before continuing your plan; if it is unclear, ask in chat.')
  return lines.join('\n')
}

/** What building the steering message needs from the plugin. */
export interface SketchHost {
  sketchView(strokes: readonly (readonly number[])[], noGo?: readonly number[]): Promise<{ shot: { data: Uint8Array; width: number; height: number }; circles: SketchCircle[] }>
  /** Store the image; returns the attachment ref for an image block. */
  saveImage(shot: { data: Uint8Array; width: number; height: number }): Promise<unknown>
  log(message: string): void
}

/**
 * The content blocks of the user message a sketch becomes: the text (always,
 * even if the screenshot fails, so the note is never lost) and, for vision
 * models, the screenshot with the marks painted in.
 */
export async function sketchContent(host: SketchHost, sketch: Sketch, vision: boolean): Promise<unknown[]> {
  let circles: SketchCircle[] = []
  let image: unknown
  let size: { width: number; height: number } | undefined
  if (sketch.strokes.length > 0) {
    try {
      const view = await host.sketchView(sketch.strokes, sketch.noGo)
      circles = view.circles
      size = { width: view.shot.width, height: view.shot.height }
      if (vision) image = await host.saveImage(view.shot)
    } catch (error) {
      host.log(`sketch: screenshot failed, sending the note only: ${String(error)}`)
    }
  }
  const content: unknown[] = [{ type: 'text', text: sketchMessage(sketch, circles, vision && image !== undefined, size) }]
  if (image !== undefined) content.push({ type: 'image', attachment: image })
  return content
}

/**
 * An area the user marked off-limits for the rest of the turn, in physical px.
 * With `hwnd` it belongs to that window and follows it when the window moves.
 */
export interface NoGoZone {
  x: number
  y: number
  width: number
  height: number
  hwnd?: number
  /** Offset of the zone from the window's top-left when it was drawn. */
  dx?: number
  dy?: number
}

/** Physical rectangles of the strokes drawn with the no-go pen (a tap or thin line still covers an area). */
export function noGoRects(sketch: { strokes: readonly (readonly number[])[]; noGo?: readonly number[] | undefined }): NoGoZone[] {
  const rects: NoGoZone[] = []
  for (const index of sketch.noGo ?? []) {
    const flat = sketch.strokes[index]
    if (!flat || flat.length < 2) continue
    const b = strokeBounds(flat)
    const padX = Math.max(0, (40 - b.width) / 2), padY = Math.max(0, (40 - b.height) / 2)
    rects.push({ x: Math.round(b.x - padX), y: Math.round(b.y - padY), width: Math.round(b.width + 2 * padX), height: Math.round(b.height + 2 * padY) })
  }
  return rects
}

export function insideZone(point: { x: number; y: number }, zone: { x: number; y: number; width: number; height: number }): boolean {
  return point.x >= zone.x && point.x < zone.x + zone.width && point.y >= zone.y && point.y < zone.y + zone.height
}

interface OcrBox { x: number; y: number; width: number; height: number; text: string }
export interface OcrLine extends OcrBox { words?: OcrBox[] }

const CJK = /[　-鿿＀-￯]/

/**
 * The text one OCR pass over a larger area found inside `rect`: whole lines
 * whose box lies in it, and of the lines crossing its edge only the words
 * whose centre is inside.
 */
export function ocrTextIn(lines: readonly OcrLine[], rect: { x: number; y: number; width: number; height: number }): string {
  const out: string[] = []
  const centre = (b: OcrBox) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 })
  for (const line of lines) {
    const whole = line.x >= rect.x && line.y >= rect.y && line.x + line.width <= rect.x + rect.width && line.y + line.height <= rect.y + rect.height
    if (whole) { out.push(line.text); continue }
    if (!insideZone({ x: centre(line).x, y: centre(line).y }, { x: rect.x - line.width, y: rect.y, width: rect.width + 2 * line.width, height: rect.height })) continue
    const words = (line.words ?? []).filter(w => insideZone(centre(w), rect)).map(w => w.text)
    if (words.length === 0) continue
    out.push(words.join(words.some(w => CJK.test(w)) ? '' : ' '))
  }
  return out.join(' ').replace(/\s+/g, ' ').trim()
}

/** The steering message after the user demonstrated a step (an image block follows it when the model has vision). */
export function demoMessage(actions: readonly string[], vision: boolean, size?: { width: number; height: number }): string {
  const lines = ['[Demonstration] The user paused you and showed you how to do this step themselves.']
  if (actions.length > 0) {
    lines.push('What they did, in order (screenshot coordinates; typed text itself is not recorded):')
    lines.push(...actions)
  } else {
    lines.push('No clicks were recorded (they may have used only the keyboard): look at the screen to see what changed.')
  }
  lines.push(vision && size
    ? `The attached ${size.width}x${size.height} screenshot shows the screen after their demonstration and is now your latest screenshot.`
    : 'Take a screenshot to see the screen after their demonstration.')
  lines.push('Continue the task the way they showed (do not undo it). If it is a routine worth repeating, offer to save it with app_skill save_macro.')
  return lines.join('\n')
}

/** What the agent reads after the user answered a show_user choice. */
export function pickResult(answer: { index: number; note: string }, labels: readonly string[], choices: readonly string[], ms: number): string {
  const secs = `after ${Math.max(1, Math.round(ms / 1000))} s`
  const note = answer.note ? ` and wrote: "${answer.note}"` : ''
  if (answer.index >= 0 && answer.index < choices.length) {
    const label = labels[answer.index] ? ` ${labels[answer.index]}` : ''
    return `The user picked choice ${answer.index + 1}${label} (${choices[answer.index]}) ${secs}${note}. Go on with that one.`
  }
  if (answer.note) return `The user picked none of the choices ${secs}${note}. Follow what they wrote.`
  return `The user dismissed the choice ${secs} (none fits). Ask in chat what they want instead of guessing.`
}
