import { type Driver, type MouseButton, type PageFunction, type PressOptions } from './types.js'
import { defaultClickHoldMs } from '../motion/click-model.js'
import { FIELD_TEXT_JS } from '../page-functions.js'
import type { FieldReading } from '../typing/typer.js'

/**
 * Minimal structural shape of a Playwright `Page`. Declared locally so myuri has
 * no hard dependency on `playwright-core` (it is an optional peer). Any object
 * with these members works — real Playwright pages, patchright, camoufox-js.
 */
export interface PlaywrightLikePage {
  mouse: {
    move(x: number, y: number, options?: { steps?: number }): Promise<void>
    down(options?: { button?: MouseButton; clickCount?: number }): Promise<void>
    up(options?: { button?: MouseButton; clickCount?: number }): Promise<void>
    wheel(deltaX: number, deltaY: number): Promise<void>
  }
  keyboard: {
    down(key: string): Promise<void>
    up(key: string): Promise<void>
    press(key: string, options?: { delay?: number }): Promise<void>
    insertText(text: string): Promise<void>
  }
  // Playwright's evaluate has many overloads; this is the (fn, arg) form we use.
  evaluate<A, R>(fn: PageFunction<A, R>, arg: A): Promise<R>
  isClosed(): boolean
  /** The page's frames, to read a field in a frame of another origin. */
  mainFrame?(): PlaywrightLikeFrame
}

/** The part of a Playwright frame the field reading uses. */
export interface PlaywrightLikeFrame {
  evaluate<A, R>(fn: PageFunction<A, R>, arg: A): Promise<R>
  childFrames(): PlaywrightLikeFrame[]
  frameElement(): Promise<{ evaluate<R>(fn: (el: Element) => R): Promise<R>; dispose(): Promise<void> }>
}

/** Whether `frame` (an iframe element) has the focus of its document, through open shadow roots. */
const HOLDS_FOCUS = (frame: Element): boolean => {
  let el: Element | null = frame.ownerDocument.activeElement
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
  return el === frame
}

/** The focused field in `frame` (its place and text), going into the frame of another origin that has the focus. */
async function fieldIn(frame: PlaywrightLikeFrame): Promise<FieldReading | null> {
  const read = (await frame.evaluate(FIELD_TEXT_JS, { key: true })) as FieldReading | { key: string; frame: true } | null
  if (!read || !('frame' in read)) return read
  for (const child of frame.childFrames()) {
    const element = await child.frameElement().catch(() => null)
    if (!element) continue
    const focused = await element.evaluate(HOLDS_FOCUS).finally(() => element.dispose())
    if (focused) {
      const inner = await fieldIn(child)
      return inner && { key: `${read.key}|${inner.key}`, text: inner.text }
    }
  }
  return null
}


/**
 * Default driver: wraps a Playwright-compatible page. Mouse position is tracked
 * so `click()` presses at the last moved-to point.
 */
export function playwrightDriver(page: PlaywrightLikePage): Driver {
  const field = async (): Promise<FieldReading | null> => {
    if (page.mainFrame) return fieldIn(page.mainFrame())
    const read = (await page.evaluate(FIELD_TEXT_JS, { key: true })) as FieldReading | { frame: true } | null
    return read && 'text' in read ? read : null
  }
  return {
    async move(x, y) {
      await page.mouse.move(x, y)
    },
    async click(button: MouseButton = 'left', clickCount = 1, holdMs = defaultClickHoldMs(clickCount)) {
      await page.mouse.down({ button, clickCount })
      if (holdMs > 0) await new Promise((r) => setTimeout(r, holdMs))
      await page.mouse.up({ button, clickCount })
    },
    async mouseDown(button: MouseButton = 'left') {
      await page.mouse.down({ button })
    },
    async mouseUp(button: MouseButton = 'left') {
      await page.mouse.up({ button })
    },
    async down(key) {
      await page.keyboard.down(key)
    },
    async up(key) {
      await page.keyboard.up(key)
    },
    async wheel(deltaX, deltaY) {
      await page.mouse.wheel(deltaX, deltaY)
    },
    async press(key, options?: PressOptions) {
      await page.keyboard.press(key, options?.delay != null ? { delay: options.delay } : undefined)
    },
    async insertText(text) {
      await page.keyboard.insertText(text)
    },
    evaluate<A, R>(fn: PageFunction<A, R>, arg: A): Promise<R> {
      return page.evaluate(fn, arg)
    },
    isClosed() {
      return page.isClosed()
    },
    async fieldText() {
      return (await field())?.text ?? null
    },
    field,
  }
}
