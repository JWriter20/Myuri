import { type BoundingBox, type ViewportSize } from '../math.js'
import { primaryModifier, type Os } from '../target-os.js'
import { FIELD_TEXT_JS } from '../page-functions.js'
import type { FieldReading } from '../typing/typer.js'

/** Mouse button for `click`. */
export type MouseButton = 'left' | 'right' | 'middle'

/** Options accepted by `Driver.press`. */
export interface PressOptions {
  /** Milliseconds to hold the key between keydown and keyup. */
  delay?: number
}

/**
 * A page-context function: it is serialized and executed inside the page, so it
 * may only reference its single argument and page globals (no closures over
 * Node state). Mirrors `page.evaluate(fn, arg)` in Playwright/Puppeteer and
 * `Runtime.evaluate` in raw CDP.
 */
export type PageFunction<A, R> = (arg: A) => R | Promise<R>

/**
 * The single seam myuri needs to drive a browser. Split into input primitives
 * (dispatch synthetic events) and a query seam (`evaluate`) that every DOM
 * measurement is built on. Everything geometric — element boxes, occlusion,
 * scroll offsets, viewport — runs through `evaluate`, so any backend that can
 * run JS in the page and dispatch input can be wrapped.
 *
 * Build one with {@link defineDriver}, which supplies defaults for the optional
 * members, or use a prebuilt wrapper from `@jwriter20/myuri/drivers`.
 */
export interface Driver {
  // ---- input primitives (required) ----
  /** Move the mouse to viewport coordinates (already clamped/rounded by core). */
  move(x: number, y: number): Promise<void>
  /**
   * Press-and-release the mouse at its current position. `clickCount` is the
   * click's place in a multi-click (2 and 3 continue a double/triple click,
   * which browsers use to select a word/line). Defaults to 1. `holdMs` is
   * how long to hold the button between down and up; the cursor draws one per
   * click from recorded people (see `motion/click-model.ts`). Without one,
   * the prebuilt drivers draw their own (`defaultClickHoldMs`).
   */
  click(button?: MouseButton, clickCount?: number, holdMs?: number): Promise<void>
  /** Press a modifier/key down (no release). */
  down(key: string): Promise<void>
  /** Release a previously held key. */
  up(key: string): Promise<void>
  /** Dispatch a wheel event at the current mouse position. */
  wheel(deltaX: number, deltaY: number): Promise<void>
  /** Press-and-release a single key by name (e.g. "a", "Enter", "Backspace"). */
  press(key: string, options?: PressOptions): Promise<void>

  // ---- query seam (required) ----
  /** Run `fn(arg)` in the page and resolve with its JSON-serializable result. */
  evaluate<A, R>(fn: PageFunction<A, R>, arg: A): Promise<R>

  // ---- optional (defaults supplied by defineDriver) ----
  /** Insert text at the focus (fast path for paste). Defaults to clipboard paste. */
  insertText?(text: string): Promise<void>
  /** Put text on the clipboard. Defaults to `navigator.clipboard` via evaluate. */
  setClipboard?(text: string): Promise<void>
  /**
   * The focused text field's text, or null when none can be read
   * (`FIELD_TEXT_JS`). Defaults to reading it from the page's document, so a
   * field in a frame of another origin is not read; the Playwright drivers
   * read it in that frame.
   */
  fieldText?(): Promise<string | null>
  /**
   * The focused element's place (`key`, as `FIELD_TEXT_JS` names it) and its text (null when it is no text field), or null when
   * nothing has the focus or it cannot be read. The typer checks its field by it. Defaults as `fieldText` does; with a `fieldText`
   * of its own, `{ key: '', text }` with that text, null or not.
   */
  field?(): Promise<FieldReading | null>
  /** Whether the page/target is gone. Defaults to always-open. */
  isClosed?(): boolean
  /** Press a mouse button without releasing it (for drags). No default: `drag` needs it. */
  mouseDown?(button?: MouseButton): Promise<void>
  /** Release a button pressed with `mouseDown`. */
  mouseUp?(button?: MouseButton): Promise<void>
  /** Release backend resources (e.g. detach a CDP session). Defaults to no-op. */
  dispose?(): Promise<void>
}

/** A driver with every optional member resolved — what the core consumes. */
export interface ResolvedDriver extends Required<Omit<Driver, 'dispose'>> {
  dispose(): Promise<void>
}

export interface WaitForElementOptions {
  state?: 'attached' | 'visible'
  timeout?: number
}

/** Re-exported for driver authors. */
export type { BoundingBox, ViewportSize }

/**
 * Normalize a user-supplied {@link Driver} into a {@link ResolvedDriver} by
 * filling in defaults for the optional members. `setClipboard` and `insertText`
 * are implemented in terms of `evaluate`/`press` so a minimal driver only needs
 * the input primitives plus `evaluate`.
 */
function missing(name: string): () => Promise<void> {
  return async () => {
    throw new Error(`myuri: this driver has no ${name}(), which drag needs`)
  }
}

/**
 * `os` is the OS the browser claims: the default `insertText` pastes with its
 * modifier. Without it, the modifier is read from the page's
 * `navigator.platform`.
 */
export function defineDriver(driver: Driver, options: { os?: Os } = {}): ResolvedDriver {
  const setClipboard =
    driver.setClipboard?.bind(driver) ??
    (async (text: string): Promise<void> => {
      await driver.evaluate(async (t: string) => {
        // Prefer the async Clipboard API; fall back to a hidden textarea for
        // pages without clipboard permission.
        const nav = navigator as Navigator & {
          clipboard?: { writeText?: (s: string) => Promise<void> }
        }
        if (nav.clipboard?.writeText) {
          await nav.clipboard.writeText(t)
          return
        }
        const ta = document.createElement('textarea')
        ta.value = t
        ta.style.position = 'fixed'
        ta.style.left = '-9999px'
        document.body.appendChild(ta)
        ta.focus()
        ta.select()
        document.execCommand('copy')
        document.body.removeChild(ta)
      }, text)
    })

  const insertText =
    driver.insertText?.bind(driver) ??
    (async (text: string): Promise<void> => {
      // No native insert: place on the clipboard and paste with the platform
      // modifier, the *browser's* platform, not the automation host's.
      await setClipboard(text)
      const mod =
        options.os !== undefined
          ? primaryModifier(options.os)
          : (await driver.evaluate(() => /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent), null))
            ? 'Meta'
            : 'Control'
      await driver.down(mod)
      await driver.press('v')
      await driver.up(mod)
    })

  // Playwright/Puppeteer press() only knows named keys + US-layout printables;
  // any other single code point (an AZERTY 'é' typo slip, emoji, CJK) throws
  // "Unknown key" and aborts typing mid-field — insert those as text instead,
  // exactly what Playwright's own keyboard.type() does for such characters.
  const rawPress = driver.press.bind(driver)
  const press = async (key: string, options?: PressOptions): Promise<void> => {
    if (Array.from(key).length === 1 && !/^[\x20-\x7e]$/.test(key)) return insertText(key)
    return rawPress(key, options)
  }

  return {
    move: driver.move.bind(driver),
    click: driver.click.bind(driver),
    down: driver.down.bind(driver),
    up: driver.up.bind(driver),
    wheel: driver.wheel.bind(driver),
    press,
    evaluate: driver.evaluate.bind(driver),
    insertText,
    setClipboard,
    isClosed: driver.isClosed?.bind(driver) ?? (() => false),
    fieldText:
      driver.fieldText?.bind(driver) ??
      (async () => {
        const text = await driver.evaluate(FIELD_TEXT_JS, null)
        return typeof text === 'string' ? text : null
      }),
    // A driver that reads the field its own way and names no place keeps that reading, unchecked: `key` the same every time,
    // even when its text is null, as it cannot tell that nothing has the focus from a field it cannot read.
    field:
      driver.field?.bind(driver) ??
      (driver.fieldText && (async () => ({ key: '', text: await driver.fieldText!() }))) ??
      (async () => {
        const read = (await driver.evaluate(FIELD_TEXT_JS, { key: true })) as FieldReading | { frame: true } | null
        return read && 'text' in read ? read : null
      }),
    mouseDown: driver.mouseDown?.bind(driver) ?? missing('mouseDown'),
    mouseUp: driver.mouseUp?.bind(driver) ?? missing('mouseUp'),
    dispose: driver.dispose?.bind(driver) ?? (async () => {}),
  }
}
