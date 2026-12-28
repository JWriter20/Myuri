import type { BoundingBox, Vector } from './math.js'

/**
 * The functions the smart actions run in the page (actions.ts). They are
 * self-contained, so each can be serialized into an `evaluate`; the Python
 * package runs the same source, from page_functions.json (scripts/page-functions.mjs).
 * Coordinates are in the viewport of the window that runs them. That window
 * is `document.defaultView`, never `window`: in an isolated world `window` may
 * be the world's own global, which no element's `defaultView` is.
 */

/**
 * The element a selector names: CSS (through open shadow roots), `xpath=` or
 * a bare XPath, `a >> b` to descend into a's shadow root and `a >>> b` into
 * a's same-origin iframe. Null when nothing matches.
 */
export const RESOLVE_SELECTOR_JS = (selector: string): Element | null => {
  function resolve(s: string): Element | null {
    // `a >> b`: descend into a's shadow root; `a >>> b`: descend into a's
    // same-origin iframe document.
    if (s.includes('>>')) {
      const tokens = s.split(/\s*(>>>|>>)\s*/).filter(Boolean)
      let root: Document | ShadowRoot | Element = document
      let el: Element | null = null
      let hop = ''
      for (const t of tokens) {
        if (t === '>>' || t === '>>>') {
          hop = t
          continue
        }
        if (el) {
          if (hop === '>>>') {
            let doc: Document | null = null
            try {
              doc = (el as HTMLIFrameElement).contentDocument
            } catch {
              doc = null // cross-origin
            }
            if (!doc) return null
            root = doc
          } else {
            root = (el as Element).shadowRoot || (el as Element)
          }
        }
        el = (root as ParentNode).querySelector(t)
        if (!el) return null
      }
      return el
    }
    if (s.indexOf('xpath=') === 0 || s[0] === '/' || s[0] === '(') {
      const expr = s.indexOf('xpath=') === 0 ? s.slice(6) : s
      try {
        return document.evaluate(expr, document, null, 9, null).singleNodeValue as Element | null
      } catch {
        return null
      }
    }
    const direct = document.querySelector(s)
    if (direct) return direct
    const stack: Array<Document | ShadowRoot> = [document]
    while (stack.length) {
      const root = stack.pop() as Document | ShadowRoot
      const found = root.querySelector(s)
      if (found) return found
      root.querySelectorAll('*').forEach((e) => {
        if ((e as Element).shadowRoot) stack.push((e as Element).shadowRoot as ShadowRoot)
      })
    }
    return null
  }
  return resolve(selector)
}

/**
 * The box an element is drawn in: a slotted element's slot, else its parent,
 * else the host of its shadow root; null at the top of its document. Every
 * climb that looks for what scrolls, clips or covers an element goes this way,
 * up the tree as drawn: content slotted into a scroller in a shadow root
 * scrolls in that scroller, though its parent is the host.
 */
export const DRAWN_PARENT_JS = (n: Element): Element | null =>
  n.assignedSlot || n.parentElement || ((n.getRootNode() as ShadowRoot).host as Element | undefined) || null

/**
 * A page function that climbs the tree as drawn: `fn` is given
 * DRAWN_PARENT_JS first. What a driver sends the page is the function's text,
 * with the helper's text written into it, so no code is compiled from a
 * string here or in the page (a strict CSP allows it).
 */
const climbing = <T, A, R>(fn: (up: typeof DRAWN_PARENT_JS, el: T, arg: A) => R): ((el: T, arg: A) => R) =>
  Object.defineProperty((el: T, arg: A): R => fn(DRAWN_PARENT_JS, el, arg), 'toString', {
    value: () => `(el, arg) => (${fn})(${DRAWN_PARENT_JS}, el, arg)`,
  })

export interface HitTestArgs {
  x: number
  y: number
  /** A press also misses a disabled target. */
  pressing: boolean
}

/**
 * Why a press at a point would miss the element, or null when it lands on the
 * element, its label's control, or the button or link it is in. The point is
 * the element's middle when `at` is null.
 */
export const HIT_TEST_JS = climbing((up, e: Element, at: HitTestArgs | null): string | null => {
  // A press reaches a frame's document only on the frame itself, not on a link or button around it.
  const frame = e.localName === 'iframe' || e.localName === 'frame'
  const field = (!frame && (e.closest('label') as HTMLLabelElement | null)?.control) || e
  const target = frame || e.matches('input, textarea, select') ? e : e.closest('button, [role=button], a, [role=link]') || e
  if (at?.pressing && (target.matches(':disabled') || target.closest('[aria-disabled="true"]')))
    return 'element is not enabled'
  // The point is in this window; elementFromPoint takes it in the element's own frame.
  let x = 0
  let y = 0
  if (at) {
    x = at.x
    y = at.y
    for (let win: Window | null = e.ownerDocument.defaultView; win && win !== document.defaultView && win.frameElement; win = win.parent) {
      const fe = win.frameElement as HTMLElement
      const fr = fe.getBoundingClientRect()
      x -= fr.x + fe.clientLeft
      y -= fr.y + fe.clientTop
    }
  } else {
    const r = e.getBoundingClientRect()
    x = r.left + r.width / 2
    y = r.top + r.height / 2
  }
  // The shadow roots around the element: a closed one is not on its host, but is the root of what is in it.
  const roots: ShadowRoot[] = []
  for (let r = e.getRootNode() as ShadowRoot; r.host; r = r.host.getRootNode() as ShadowRoot) roots.push(r)
  // Down from the document, into a root only where its host is hit: asked of
  // the root alone, Firefox does not say what outside of it covers the point.
  let hit = e.ownerDocument.elementFromPoint(x, y)
  while (hit) {
    const host: Element = hit
    const inner = (host.shadowRoot ?? roots.find((r) => r.host === host))?.elementFromPoint(x, y)
    if (!inner || inner === host) break
    hit = inner
  }
  // Up the tree as drawn: a slotted node sits in its slot, so a slotted icon is inside the shadow button it fills.
  for (let n: Element | null = hit; n; n = up(n)) {
    if (n === e || n === target || n === field || (n as HTMLLabelElement).control === field) return null
  }
  return hit ? `<${hit.localName}> intercepts pointer events` : 'element is not at the point'
})

export interface FrameView {
  /** The viewport of the frame's window. */
  box: BoundingBox
  /** The part of it that shows; of no size when none does. */
  clip: BoundingBox
  /** Whether a wheel scrolls the frame's window: not one of a frame with `scrolling="no"`. */
  scrolls: boolean
}

/**
 * Where a frame element's window is in the window that runs this, and the
 * part of it that shows there: its viewport less what the frame's clipping
 * ancestors, this window's own viewport and `shown` (the part of this window
 * that shows, when it is a frame too) cut off. What merely covers the frame is
 * the hit test's to find.
 */
export const FRAME_VIEW_JS = climbing((up, frame: Element, shown: BoundingBox | null): FrameView => {
  const doc = frame.ownerDocument
  const view = doc.defaultView as Window
  const style = view.getComputedStyle(frame)
  const px = (v: string) => parseFloat(v) || 0
  // An element's padding box as it is drawn: its rect is scaled by a transform
  // or a zoom, its client and offset sizes are not. An SVG element has no such
  // sizes, and is taken whole.
  const inside = (n: HTMLElement) => {
    const r = n.getBoundingClientRect()
    if (n.offsetWidth === undefined) return { x: r.x, y: r.y, width: r.width, height: r.height, sx: 1, sy: 1 }
    const sx = n.offsetWidth ? r.width / n.offsetWidth : 1
    const sy = n.offsetHeight ? r.height / n.offsetHeight : 1
    return { x: r.x + n.clientLeft * sx, y: r.y + n.clientTop * sy, width: n.clientWidth * sx, height: n.clientHeight * sy, sx, sy }
  }
  const f = inside(frame as HTMLElement)
  const x = f.x + px(style.paddingLeft) * f.sx
  const y = f.y + px(style.paddingTop) * f.sy
  const width = Math.max(0, f.width - (px(style.paddingLeft) + px(style.paddingRight)) * f.sx)
  const height = Math.max(0, f.height - (px(style.paddingTop) + px(style.paddingBottom)) * f.sy)
  let left = x
  let top = y
  let right = x + width
  let bottom = y + height
  const cut = (l: number, t: number, r: number, b: number) => {
    left = Math.max(left, l)
    top = Math.max(top, t)
    right = Math.min(right, r)
    bottom = Math.min(bottom, b)
  }
  // An ancestor clips the frame when it clips its overflow and is in the
  // frame's containing block chain. An absolutely positioned box skips its
  // static ancestors, and a fixed one all of them, but for an ancestor that
  // holds fixed boxes too: one with a transform, a filter, a perspective or
  // containment. Each axis clips on its own (`overflow-x: clip` leaves the
  // other axis showing), and paint containment clips both. The body's overflow
  // is the viewport's. Nothing around an element in the top layer clips it.
  // An inline box takes no overflow, transform or containment, a table's row or
  // column no overflow or containment, and `display: contents` leaves no box.
  // A size container has no layout containment, so it holds no positioned box.
  let position = style.position
  const set = (v: string | undefined) => !!v && v !== 'none' && v !== 'normal'
  const contains = (s: CSSStyleDeclaration, what: RegExp) => what.test(s.contain || '')
  const holdsFixed = (s: CSSStyleDeclaration, inline: boolean, boxed: boolean) =>
    set(s.filter) ||
    set((s as any).backdropFilter) ||
    /filter/.test(s.willChange || '') ||
    (!inline &&
      (set(s.transform) ||
        set(s.perspective) ||
        set((s as any).translate) ||
        set((s as any).rotate) ||
        set((s as any).scale) ||
        (boxed && contains(s, /layout|paint|strict|content/)) ||
        /transform|perspective|translate|rotate|scale/.test(s.willChange || '')))
  const inTopLayer = (n: Element) =>
    [':popover-open', ':modal', ':fullscreen'].some((state) => {
      try {
        return n.matches(state)
      } catch {
        return false // a browser without it
      }
    })
  for (let n: Element | null = frame; n && !inTopLayer(n); ) {
    n = up(n)
    if (!n || n === doc.body || n === doc.documentElement) break
    const s = view.getComputedStyle(n)
    if (s.display === 'contents') continue
    // An SVG element's `display` says inline of one that clips.
    const inline = /^(inline|ruby.*)$/.test(s.display) && (n as HTMLElement).offsetWidth !== undefined
    const boxed = !inline && !/^table-(row|column|header|footer)/.test(s.display)
    if (!holdsFixed(s, inline, boxed) && (position === 'fixed' || (position === 'absolute' && s.position === 'static'))) continue
    const paint = boxed && contains(s, /paint|strict|content/)
    const clipX = paint || (boxed && s.overflowX !== 'visible')
    const clipY = paint || (boxed && s.overflowY !== 'visible')
    if (clipX || clipY) {
      const b = inside(n as HTMLElement)
      // How far past its padding box a box that is no scroller lets its content
      // show: its clip margin, which can start at the border or the content box.
      const from: string = (s as any).overflowClipMargin || ''
      const length = px(/[\d.]+/.exec(from)?.[0] ?? '')
      const past = (overflow: string, border: string, padding: string) =>
        !/clip|visible/.test(overflow) ? 0 : length + (/border/.test(from) ? px(border) : /content/.test(from) ? -px(padding) : 0)
      cut(
        clipX ? b.x - past(s.overflowX, s.borderLeftWidth, s.paddingLeft) * b.sx : -Infinity,
        clipY ? b.y - past(s.overflowY, s.borderTopWidth, s.paddingTop) * b.sy : -Infinity,
        clipX ? b.x + b.width + past(s.overflowX, s.borderRightWidth, s.paddingRight) * b.sx : Infinity,
        clipY ? b.y + b.height + past(s.overflowY, s.borderBottomWidth, s.paddingBottom) * b.sy : Infinity,
      )
    }
    position = s.position
  }
  cut(0, 0, view.innerWidth, view.innerHeight)
  if (shown) cut(shown.x, shown.y, shown.x + shown.width, shown.y + shown.height)
  return {
    box: { x, y, width, height },
    clip: { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) },
    scrolls: !/^(no|off|noscroll)$/i.test(frame.getAttribute('scrolling') || ''),
  }
})

/** The element's border box in the viewport of the window that runs this, or null when it has no size. */
export const BOX_JS = (el: Element): BoundingBox | null => {
  const r = el.getBoundingClientRect()
  if (r.width === 0 && r.height === 0) return null
  let x = r.x
  let y = r.y
  for (let win: Window | null = el.ownerDocument.defaultView; win && win !== document.defaultView && win.frameElement; win = win.parent) {
    const fe = win.frameElement as HTMLElement
    const fr = fe.getBoundingClientRect()
    x += fr.x + fe.clientLeft
    y += fr.y + fe.clientTop
  }
  return { x, y, width: r.width, height: r.height }
}

export interface FocusedField {
  /** Viewport box in top-page coordinates. */
  box: BoundingBox
  empty: boolean
  /** Whether the field's whole content is selected. */
  selection: 'all' | 'partial'
  /** Paragraph count; triple-click selects one paragraph at a time. */
  lines: number
  /** An <input>: triple-click selects it all wherever it lands. */
  singleLine: boolean
  /**
   * The first line's text span (x from..to, y band), in top-page coordinates.
   * Firefox selects nothing when a triple-click in a textarea or editor lands
   * in the blank space after the text.
   */
  firstLineSpan: { left: number; right: number; top: number; bottom: number }
  /** Rendered line count (wrapped paragraphs span several). */
  visualLines: number
  scrollTop: number
  /** A point on the first line of text (near its start), in top-page coordinates. */
  firstLine: Vector
}

/**
 * The Cursor's clearExisting: the focused field, found by following focus
 * through open shadow roots and same-origin iframes. Null when no field has
 * focus (or it sits in a cross-origin frame). Tag names, not instanceof, since
 * elements in an iframe belong to that frame's realm.
 */
/**
 * The focused text field's text (an input's or textarea's value, an editor's
 * text), through open shadow roots and same-origin frames; null when no text
 * field has the focus or it is in a closed shadow root; `{ frame: true }` when
 * the focus is in a frame this document cannot enter (another origin), whose
 * own document a driver may read (the Playwright driver's `fieldText` does; the
 * default gives null, and one who evaluates this directly gets the `{ frame: true }`). The typer reads it to correct what it typed.
 *
 * With `{ key: true }` it gives `{ key, text }` (or `{ key, frame: true }`): `key` names the focused element by its place in its
 * documents and shadow roots, so the typer can tell a later read of another element (a code box that moved the focus on) from
 * one of the field it typed in.
 */
export const FIELD_TEXT_JS = (
  arg?: { key: true } | null,
): string | null | { frame: true } | { key: string; text: string | null } | { key: string; frame: true } => {
  const place = (e: Element): string => {
    const at: number[] = []
    for (let n: Node = e, p = n.parentNode; p && p.nodeType !== 9; n = p, p = n.parentNode) {
      at.push(Array.prototype.indexOf.call((p as ParentNode).children, n))
      if (p.nodeType === 11) break
    }
    return at.reverse().join('.')
  }
  let el = document.activeElement as HTMLElement | null
  let key = el ? place(el) : ''
  for (;;) {
    if (!el) return null
    if (el.shadowRoot?.activeElement) {
      el = el.shadowRoot.activeElement as HTMLElement
      key += '>' + place(el)
    } else if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      let doc: Document | null = null
      try {
        doc = (el as HTMLIFrameElement).contentDocument
      } catch {
        doc = null
      }
      if (!doc) return arg?.key ? { key, frame: true } : { frame: true }
      el = doc.activeElement as HTMLElement | null
      if (el) key += '|' + place(el)
    } else break
  }
  const text = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? (el as HTMLInputElement).value : el.isContentEditable ? el.innerText.replace(/\n+$/, '') : null
  return arg?.key ? { key, text } : text
}

export const FOCUSED_FIELD_JS = (): FocusedField | null => {
  let el = document.activeElement as HTMLElement | null
  let ox = 0
  let oy = 0
  for (;;) {
    if (!el) return null
    if (el.shadowRoot?.activeElement) {
      el = el.shadowRoot.activeElement as HTMLElement
    } else if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      let doc: Document | null = null
      try {
        doc = (el as HTMLIFrameElement).contentDocument
      } catch {
        doc = null
      }
      if (!doc) return null
      const fr = el.getBoundingClientRect()
      ox += fr.x + el.clientLeft
      oy += fr.y + el.clientTop
      el = doc.activeElement as HTMLElement | null
    } else {
      break
    }
  }
  const doc = el.ownerDocument
  // A frame's body only counts when it is itself the editor (designMode or
  // contenteditable), as rich-text editors built on iframes do.
  if (el === doc.body && !el.isContentEditable) return null
  const r = el.getBoundingClientRect()
  const cs = (doc.defaultView ?? window).getComputedStyle(el)
  const isTextControl = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'
  const control = el as HTMLInputElement
  const text = isTextControl ? control.value : el.innerText.replace(/\n+$/, '')
  const lineHeight = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2
  let firstLine = {
    x: r.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft) + 6,
    y: r.top + parseFloat(cs.borderTopWidth) + parseFloat(cs.paddingTop) - el.scrollTop + lineHeight / 2,
  }
  const contentLeft = r.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft)
  const lineTop = r.top + parseFloat(cs.borderTopWidth) + parseFloat(cs.paddingTop) - el.scrollTop
  let span = { left: contentLeft, right: contentLeft, top: lineTop, bottom: lineTop + lineHeight }
  if (el.tagName === 'TEXTAREA') {
    const ctx = doc.createElement('canvas').getContext('2d')
    if (ctx) {
      ctx.font = cs.font
      span.right = contentLeft + ctx.measureText(text.split('\n')[0]).width
    }
  }
  let selection: 'all' | 'partial'
  if (isTextControl) {
    // email/number inputs expose no selection range; they are single-line,
    // which triple-click always selects whole.
    selection =
      control.selectionStart == null || (control.selectionStart === 0 && control.selectionEnd === text.length)
        ? 'all'
        : 'partial'
  } else {
    selection = String(doc.getSelection()).trim() === el.innerText.trim() ? 'all' : 'partial'
    // Rich content: aim at the first visible character instead.
    const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = (n.textContent ?? '').search(/\S/)
      if (i < 0) continue
      const range = doc.createRange()
      range.setStart(n, i)
      range.setEnd(n, i + 1)
      const c = range.getBoundingClientRect()
      firstLine = { x: c.left + c.width / 2 + 4, y: c.top + c.height / 2 }
      range.setEnd(n, (n.textContent ?? '').length)
      const line = range.getClientRects()[0] ?? c
      span = { left: c.left, right: line.right, top: line.top, bottom: line.bottom }
      break
    }
  }
  return {
    box: { x: r.x + ox, y: r.y + oy, width: r.width, height: r.height },
    empty: text.trim() === '',
    selection,
    lines: text === '' ? 1 : text.split('\n').length,
    singleLine: el.tagName === 'INPUT',
    firstLineSpan: { left: span.left + ox, right: span.right + ox, top: span.top + oy, bottom: span.bottom + oy },
    visualLines: Math.ceil(el.scrollHeight / lineHeight),
    scrollTop: el.scrollTop,
    firstLine: { x: firstLine.x + ox, y: firstLine.y + oy },
  }
}

type PageFunction = (el: any, arg: any) => unknown
const onSelectorCache = new Map<PageFunction, (arg: { selector: string; arg: unknown }) => unknown>()

/**
 * A page function `(el, arg) => ...` run on the element a selector names,
 * taking `{ selector, arg }`; null when nothing matches. Composed here, not
 * in the page, so the page needs no `eval` under a strict CSP.
 */
export function onSelector<A, R>(fn: (el: Element, arg: A) => R): (arg: { selector: string; arg: A }) => R | null {
  let composed = onSelectorCache.get(fn as PageFunction)
  if (!composed) {
    composed = new Function(
      'a',
      `const el = (${RESOLVE_SELECTOR_JS})(a.selector); return el ? (${fn})(el, a.arg) : null`,
    ) as (arg: { selector: string; arg: unknown }) => unknown
    onSelectorCache.set(fn as PageFunction, composed)
  }
  return composed as (arg: { selector: string; arg: A }) => R | null
}

export interface SettleArgs {
  /**
   * The element's box (in the window that runs this) before the input that
   * moves it, or null. Until the element leaves it, the scroll is taken as
   * not begun, and the wait goes on for up to `begin` frames.
   */
  from: BoundingBox | null
  /** Animation frames in a row the element and its scroll must stay the same. */
  still: number
  /** Frames a scroll is given to begin; after them an element that never left `from` is still. */
  begin: number
  /** ms: a safety stop for a page that never stops, or a tab that draws no frames. */
  timeout: number
}

/**
 * Wait until the element stops moving, as a person waits for a scroll to
 * land before aiming: its box (through same-origin frames) and its own
 * scroll offsets stay the same over `still` animation frames in a row.
 * Resolves with its box in the window that runs this, or null when it has no
 * size. A state wait, timed by the page's frames, not a fixed pause.
 */
export const SETTLE_JS = (el: Element, arg: SettleArgs): Promise<BoundingBox | null> => {
  const view = (document.defaultView ?? window) as Window
  const measure = (): { box: BoundingBox | null; key: string } => {
    const r = el.getBoundingClientRect()
    let x = r.x
    let y = r.y
    for (let win: Window | null = el.ownerDocument.defaultView; win && win !== view && win.frameElement; win = win.parent) {
      const fe = win.frameElement as HTMLElement
      const fr = fe.getBoundingClientRect()
      x += fr.x + fe.clientLeft
      y += fr.y + fe.clientTop
    }
    const box = r.width === 0 && r.height === 0 ? null : { x, y, width: r.width, height: r.height }
    return { box, key: [x, y, r.width, r.height, el.scrollTop, el.scrollLeft].join(',') }
  }
  const from = arg.from
  const left = (box: BoundingBox | null) =>
    !from || !box || box.x !== from.x || box.y !== from.y || box.width !== from.width || box.height !== from.height
  return new Promise((resolve) => {
    let last = measure()
    let moved = left(last.box)
    let same = 0
    let frames = 0
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(stop)
      resolve(last.box)
    }
    const stop = setTimeout(finish, arg.timeout)
    const tick = () => {
      if (done) return
      frames++
      const now = measure()
      if (now.key === last.key) same++
      else {
        same = 0
        last = now
        moved = moved || left(now.box)
      }
      if (same >= arg.still && (moved || frames >= arg.begin)) finish()
      else view.requestAnimationFrame(tick)
    }
    view.requestAnimationFrame(tick)
  })
}

export interface FramesArgs {
  /** Animation frames to wait. */
  frames: number
  /** ms: a safety stop for a tab that draws no frames. */
  timeout: number
}

/**
 * Wait for the page to draw `frames` animation frames, so what an input
 * changed has been laid out and painted. Resolves with the frames drawn.
 */
export const FRAMES_JS = (arg: FramesArgs): Promise<number> => {
  const view = (document.defaultView ?? window) as Window
  return new Promise((resolve) => {
    let drawn = 0
    let done = false
    const finish = () => {
      done = true
      clearTimeout(stop)
      resolve(drawn)
    }
    const stop = setTimeout(finish, arg.timeout)
    const tick = () => {
      if (done) return
      drawn++
      if (drawn >= arg.frames) finish()
      else view.requestAnimationFrame(tick)
    }
    view.requestAnimationFrame(tick)
  })
}
