import { VIEWPORT_PADDING } from './geometry.js'
import type { BoundingBox } from './math.js'
import { DRAWN_PARENT_JS, HIT_TEST_JS } from './page-functions.js'

/** One pass of the container-aware scroll planner (see SCROLL_PLAN_JS). */
export interface ScrollPlan {
  /** Target's click region is on-screen, inside the clear band, and unoccluded. */
  inView: boolean
  /** Wheel delta for the chosen scroller this pass; 0 when nothing can move the target. */
  deltaY: number
  hoverX: number
  hoverY: number
  /** The chosen scroller is the page (drives wheel-multiplier calibration). */
  isPage: boolean
  /**
   * Which scroller was chosen: 'page' for the window, else where the element
   * is in the document (child indices from the root, through shadow roots and
   * frames), which stays the same while the page keeps its layout; '' for none.
   */
  scroller?: string
  /**
   * How far (px) the chosen scroller can still scroll the way of `deltaY`. A
   * scroll that moved the target this far ran into the scroller's limit, so
   * what it moved says nothing of what a wheel px moves.
   */
  room?: number
  /**
   * The chosen scroller hides its overflow, so only the page's own wheel
   * handler scrolls it (a virtual list): a wheel that does not move the
   * target means it has none.
   */
  wheelOnly: boolean
  /** The chosen scroller's scroll offset when the plan was made. */
  offset?: number
  /**
   * Visible, clickable clip of the target: element rect ∩ ancestor scroller
   * rects ∩ pinned-bar clear band. Null when nothing usable is on-screen —
   * callers must NOT move toward the element in that case (that is the
   * edge-riding failure mode this exists to prevent).
   */
  region: BoundingBox | null
  /** The target's border box. */
  box: BoundingBox
  /** The target's left and top border widths, which Playwright's `position` is offset by. */
  borders: [number, number]
}

/** Top and bottom margin (px) of the band the target is scrolled into. */
export const SCROLL_PAD = Math.max(20, VIEWPORT_PADDING + 5)
/** Left and right margin (px) of the region the cursor may land in. */
export const SCROLL_EDGE = VIEWPORT_PADDING

export interface ScrollPlanArgs {
  finishPosition: number
  pad: number
  edge: number
  /** Where the cursor is now: the hover point is chosen near it. */
  fromX: number
  fromY: number
  /**
   * The page's viewport in the coordinates of the window the plan runs in,
   * for a plan run in a frame. Without it that window is taken to be the page's.
   */
  page?: BoundingBox
  /**
   * The part of that window's viewport that shows, in its coordinates, for a
   * plan run in a frame: what the frames around it and the page leave of it
   * (FRAME_VIEW_JS). Without it, all of the window that is on the page shows.
   */
  clip?: BoundingBox
  /**
   * The part of the element to bring into view, in that window's coordinates,
   * in place of its whole box: for a frame element, where in the frame the
   * target is.
   */
  part?: BoundingBox
  /**
   * A wheel does not scroll that window: its frame element, which only the
   * window around it can read, says `scrolling="no"` (FRAME_VIEW_JS).
   */
  still?: boolean
  /**
   * Whether a box that hides its overflow and cuts the target off is a
   * scroller, for the page's own wheel handler. Default true; false once a
   * wheel over it moved nothing, so it has none.
   */
  lists?: boolean
  /**
   * Page px one wheel event moves at least: a notch, a line or a trackpad's
   * least delta. A scroller showing too little of itself to place the target
   * at that step is brought into view by the scrollers around it first.
   * Without it, or at 0, no scroller is passed over for its step.
   */
  step?: number
}

// The plan, given the hit test a press is judged by (HIT_TEST_JS) and the climb up the tree as drawn
// (DRAWN_PARENT_JS); SCROLL_PLAN_JS passes them in, in the page.
const planScroll = (el: HTMLElement, arg: ScrollPlanArgs, hitTest: typeof HIT_TEST_JS, up: typeof DRAWN_PARENT_JS): ScrollPlan | null => {
  const view = document.defaultView
  // Offset of a node's document viewport in this window's coordinates, so
  // every rect from inside a same-origin iframe of this window is translated
  // before any band/clip math.
  const frameOffset = (node: Element): { x: number; y: number } => {
    let x = 0
    let y = 0
    let win = node.ownerDocument ? node.ownerDocument.defaultView : null
    while (win && win !== view && win.frameElement) {
      const fe = win.frameElement as HTMLElement
      const fr = fe.getBoundingClientRect()
      x += fr.x + fe.clientLeft
      y += fr.y + fe.clientTop
      win = win.parent as Window & typeof globalThis
    }
    return { x, y }
  }
  type Rect = { x: number; y: number; width: number; height: number; top: number; bottom: number; left: number; right: number }
  const rectOf = (node: Element): Rect => {
    const r = node.getBoundingClientRect()
    const o = frameOffset(node)
    return {
      x: r.x + o.x, y: r.y + o.y, width: r.width, height: r.height,
      top: r.top + o.y, bottom: r.bottom + o.y, left: r.left + o.x, right: r.right + o.x,
    }
  }
  const styleOf = (node: Element): CSSStyleDeclaration =>
    ((node.ownerDocument && node.ownerDocument.defaultView) || window).getComputedStyle(node)
  // Is this node the root of a scrollable (i.e. window-scrolled) iframe doc?
  const isFrameDocRoot = (node: Element): boolean =>
    !!node.ownerDocument &&
    node === node.ownerDocument.documentElement &&
    node.ownerDocument !== document
  // Whether a wheel scrolls a document's window: not when its viewport hides
  // overflow (the root's, or the body's where the root leaves it visible), nor
  // in a frame that says scrolling="no". A wheel there scrolls nothing, or
  // the window around the frame.
  const windowScrolls = (doc: Document): boolean => {
    if (doc === document && arg.still) return false
    const root = styleOf(doc.documentElement).overflowY
    const overflow = root === 'visible' && doc.body ? styleOf(doc.body).overflowY : root
    if (overflow === 'hidden' || overflow === 'clip') return false
    try {
      const frame = doc.defaultView?.frameElement
      return !(frame && /^(no|off|noscroll)$/i.test(frame.getAttribute('scrolling') || ''))
    } catch {
      return true // a cross-origin frame element: `still` says
    }
  }
  // Walk up the tree as drawn (a slotted node's slot, its parent, a shadow
  // root's host), then out of a same-origin frame to its frame element.
  const stepUp = (node: Element): Element | null => {
    const n = up(node)
    if (n) return n
    try {
      return ((node.getRootNode() as Document).defaultView?.frameElement as Element | null) ?? null
    } catch {
      return null
    }
  }
  const vh = window.innerHeight || document.documentElement.clientHeight
  const vw = window.innerWidth || document.documentElement.clientWidth
  // The part of this window's viewport that is on the page, and that part
  // less the page's margins. A frame's own edges take no margin: a target may
  // fill a frame shorter than the margins.
  const page = arg.page ?? { x: 0, y: 0, width: vw, height: vh }
  // What shows of this window. Like a frame's own edges, the edges of a frame
  // around it take no margin.
  const shown = arg.clip ?? { x: 0, y: 0, width: vw, height: vh }
  const shownTop = Math.max(shown.y, 0)
  const shownBottom = Math.min(shown.y + shown.height, vh)
  const shownLeft = Math.max(shown.x, 0)
  const shownRight = Math.min(shown.x + shown.width, vw)
  const viewTop = Math.max(page.y, shownTop)
  const viewBottom = Math.min(page.y + page.height, shownBottom)
  const viewLeft = Math.max(page.x, shownLeft)
  const viewRight = Math.min(page.x + page.width, shownRight)
  const padTop = Math.max(page.y + arg.pad, shownTop)
  const padBottom = Math.min(page.y + page.height - arg.pad, shownBottom)
  const part = arg.part
  const elRect: Rect = part
    ? { ...part, top: part.y, bottom: part.y + part.height, left: part.x, right: part.x + part.width }
    : rectOf(el)
  const elStyle = styleOf(el)
  // Not visible, as Playwright defines it: nothing to scroll to or press.
  if (!(elRect.width > 0 && elRect.height > 0) || elStyle.visibility === 'hidden') return null

  // Every scrollable ancestor, innermost first. A position:fixed ancestor
  // is a hard barrier: neither the page nor anything above it can move the
  // target (fixed boxes don't move with window scroll), so the chain stops
  // there — but the fixed element itself may be the scroller (sticky-bar
  // form layouts), so it's tested for scrollability before the cut.
  const chain: HTMLElement[] = []
  const wheelOnly: Element[] = []
  let pageCanMoveTarget = true
  let cur = stepUp(el)
  let depth = 0
  while (cur && depth < 60 && cur !== document.documentElement) {
    if (isFrameDocRoot(cur)) {
      // An iframe's document scrolls through its own window — a page-step
      // scoped to the frame. Continue past it into the host document.
      const w = cur.ownerDocument.defaultView!
      if (cur.scrollHeight > w.innerHeight + 1 && windowScrolls(cur.ownerDocument)) chain.push(cur as HTMLElement)
      cur = stepUp(cur)
      depth++
      continue
    }
    const st = styleOf(cur)
    const scrollable =
      cur.scrollHeight > cur.clientHeight + 1 &&
      (st.overflowY === 'scroll' || st.overflowY === 'auto')
    if (cur.ownerDocument && cur === cur.ownerDocument.body) {
      // body-as-scroller only matters when its document doesn't scroll.
      const docRoot = cur.ownerDocument.documentElement
      const docVh = cur.ownerDocument.defaultView?.innerHeight ?? vh
      if (scrollable && !(docRoot.scrollHeight > docVh + 10)) {
        chain.push(cur as HTMLElement)
      }
      if (cur === document.body) break
      cur = stepUp(cur)
      depth++
      continue
    }
    // Overflow hidden still has a scroll offset, which a site's wheel handler
    // moves (`clip` has none). It only matters when it cuts the target off.
    const cuts =
      arg.lists !== false &&
      !scrollable &&
      st.overflowY === 'hidden' &&
      cur.scrollHeight > cur.clientHeight + 1 &&
      ((r) => elRect.top < r.top - 1 || elRect.bottom > r.bottom + 1)(rectOf(cur))
    if (scrollable || cuts) chain.push(cur as HTMLElement)
    if (cuts) wheelOnly.push(cur)
    if (st.position === 'fixed') {
      // Fixed pins to its OWN frame's viewport. Only a top-document fixed
      // ancestor defeats the page-step — the host page still moves a whole
      // iframe. Inside a frame, skip to the frame element: nothing above
      // `cur` in this frame can move the target, but host scrollers can.
      if (cur.ownerDocument === document) {
        pageCanMoveTarget = false
        break
      }
      try {
        cur = (cur.ownerDocument.defaultView?.frameElement as Element | null) ?? null
      } catch {
        cur = null
      }
      depth++
      continue
    }
    cur = stepUp(cur)
    depth++
  }

  // Pinned occluder under a point: the nearest fixed/sticky ancestor of
  // whatever elementFromPoint hits there — unless it's the target itself,
  // one of its descendants, or one of its ancestors (a fixed scroll
  // container is the thing we scroll, not an occluder). Only pinned
  // occluders count: anything that scrolls WITH the target (open dropdown
  // layers, decorative wrappers) would re-occlude after every scroll and
  // wedge the retry loop into its timeout.
  // elementFromPoint that descends into open shadow roots and same-origin
  // iframes at the point, translating into each frame's viewport coordinates
  // as it goes.
  const hitAtPoint = (x: number, y: number): Element | null => {
    let hit = document.elementFromPoint(x, y)
    for (;;) {
      const inShadow = hit?.shadowRoot?.elementFromPoint(x, y)
      if (inShadow && inShadow !== hit) {
        hit = inShadow
        continue
      }
      if (!hit || (hit.tagName !== 'IFRAME' && hit.tagName !== 'FRAME')) return hit
      let inner: Document | null = null
      try {
        inner = (hit as HTMLIFrameElement).contentDocument
      } catch {
        inner = null // cross-origin
      }
      if (!inner) return hit
      const fr = hit.getBoundingClientRect()
      x -= fr.x + (hit as HTMLElement).clientLeft
      y -= fr.y + (hit as HTMLElement).clientTop
      const next = inner.elementFromPoint(x, y)
      if (!next) return hit
      hit = next
    }
  }
  // `contains` across shadow and same-origin frame boundaries.
  const containsDeep = (ancestor: Element, node: Element | null): boolean => {
    let n: Element | null = node
    while (n) {
      if (n === ancestor) return true
      n = stepUp(n)
    }
    return false
  }
  const pinnedRectAt = (x: number, y: number): { top: number; bottom: number } | null => {
    const hit = hitAtPoint(x, y)
    if (!hit || hit === el || containsDeep(el, hit) || containsDeep(hit, el)) return null
    let n: Element | null = hit
    while (n && n !== document.body && n !== document.documentElement) {
      if (isFrameDocRoot(n) || (n.ownerDocument && n === n.ownerDocument.body)) {
        n = stepUp(n)
        continue
      }
      const pos = styleOf(n).position
      if (pos === 'fixed' || pos === 'sticky') {
        return containsDeep(n, el) ? null : rectOf(n)
      }
      n = stepUp(n)
    }
    return null
  }

  // Clear band: the viewport minus pinned bars, probed at the target's
  // column. Iterates a few levels for stacked bars (banner over header).
  // A bar is left out only if it covers the target where the two overlap. If
  // the target is drawn over the bar (a fixed popup opened over the page's
  // pinned header), the band stops shrinking at that bar.
  let clearTop = padTop
  let clearBottom = padBottom
  const probeX = Math.min(Math.max(elRect.left + elRect.width / 2, viewLeft + 5), viewRight - 5)
  // The target is drawn over the bar where they overlap: a press there reaches it.
  const beneathTarget = (r: { top: number; bottom: number }): boolean => {
    const top = Math.max(r.top, elRect.top)
    const bottom = Math.min(r.bottom, elRect.bottom)
    return bottom - top >= 1 && hitTest(el, { x: probeX, y: Math.round((top + bottom) / 2), pressing: false }) == null
  }
  for (let i = 0; i < 4; i++) {
    const r = pinnedRectAt(probeX, clearTop + 1)
    if (r && r.bottom > clearTop && !beneathTarget(r)) clearTop = Math.min(r.bottom + 2, viewBottom)
    else break
  }
  for (let i = 0; i < 4; i++) {
    const r = pinnedRectAt(probeX, clearBottom - 1)
    if (r && r.top < clearBottom && !beneathTarget(r)) clearBottom = Math.max(r.top - 2, viewTop)
    else break
  }
  if (clearBottom - clearTop < 40) {
    // Band collapsed (e.g. a full-screen fixed overlay): fall back to the
    // padded viewport so scroll math stays sane; the region occlusion
    // check below still reports the target unreachable if it truly is.
    clearTop = padTop
    clearBottom = padBottom
  }

  // Visible band of a chain scroller: for an iframe doc root that's the
  // frame ELEMENT's box (the content box is taller than the viewport).
  const scrollerRectOf = (c: Element): Rect => {
    if (isFrameDocRoot(c)) {
      try {
        const fe = c.ownerDocument.defaultView?.frameElement as Element | null
        if (fe) return rectOf(fe)
      } catch { /* cross-origin — fall through */ }
    }
    return rectOf(c)
  }
  // Click region: the target's on-screen clip. Element rect ∩ every
  // ancestor scroller's rect ∩ clear band ∩ viewport edges.
  let clipTop = clearTop
  let clipBottom = clearBottom
  let clipLeft = Math.max(page.x + arg.edge, shownLeft)
  let clipRight = Math.min(page.x + page.width - arg.edge, shownRight)
  for (const c of chain) {
    const cr = scrollerRectOf(c)
    clipTop = Math.max(clipTop, cr.top)
    clipBottom = Math.min(clipBottom, cr.bottom)
    clipLeft = Math.max(clipLeft, cr.left)
    clipRight = Math.min(clipRight, cr.right)
  }
  const regionLeft = Math.max(elRect.left, clipLeft)
  const regionTop = Math.max(elRect.top, clipTop)
  const regionRight = Math.min(elRect.right, clipRight)
  const regionBottom = Math.min(elRect.bottom, clipBottom)
  const region =
    regionRight - regionLeft >= 6 && regionBottom - regionTop >= 6
      ? {
          x: regionLeft,
          y: regionTop,
          width: regionRight - regionLeft,
          height: regionBottom - regionTop,
        }
      : null

  // Occlusion across the click region (center + 4 interior points), not
  // just the element center — a target straddling a footer edge has a
  // clear center but a covered click region.
  let occluded = false
  if (region) {
    const cx = region.x + region.width / 2
    const cy = region.y + region.height / 2
    const samples: Array<[number, number]> = [
      [cx, cy],
      [cx - region.width * 0.3, cy],
      [cx + region.width * 0.3, cy],
      [cx, cy - region.height * 0.3],
      [cx, cy + region.height * 0.3],
    ]
    occluded = samples.some(([px, py]) => pinnedRectAt(Math.round(px), Math.round(py)) != null)
  }

  const bandHeight = clipBottom - clipTop
  const fullyVisible = elRect.top >= clipTop && elRect.bottom <= clipBottom
  // A target taller than its band can never be fully contained; it's in
  // view once it fills most of the band.
  const tallTarget = elRect.height > bandHeight - 4
  const inView =
    region != null &&
    !occluded &&
    (fullyVisible || (tallTarget && region.height >= bandHeight * 0.6))

  // Chosen scroller: innermost ancestor whose scroll can actually MOVE the
  // target toward finishPosition inside ITS visible band (its rect ∩ outer
  // scroller rects ∩ clear band). delta 0 = exhausted (or already placed):
  // escalate to the next ancestor, ending at the page when permitted.
  let chosen: HTMLElement | null = null
  let chosenDelta = 0
  let chosenIsPage = false
  let chosenRoom = 0
  let chosenOffset = 0
  let hoverTop = clearTop
  let hoverBottom = clearBottom
  let hoverLeft = viewLeft + 5
  let hoverRight = viewRight - 5
  const steps = chain.length + (pageCanMoveTarget && windowScrolls(document) ? 1 : 0)
  // Where the target can sit for the outer scrollers: a scroller skipped for its small band will bring the target
  // anywhere in its own box, so the outer ones only have to show that box (a list cut by the viewport edge).
  let aimTop = elRect.top
  // A scroller showing too little of itself for its wheel step, kept for when no scroller around it can show more.
  let thin: { node: HTMLElement; aim: number; delta: number; room: number; offset: number; band: [number, number, number, number] } | null = null
  const step = arg.step ?? 0
  for (let i = 0; i < steps; i++) {
    const isPageStep = i === chain.length
    const node = isPageStep ? (document.documentElement as HTMLElement) : chain[i]
    let bTop = clearTop
    let bBottom = clearBottom
    let bLeft = viewLeft + 5
    let bRight = viewRight - 5
    if (!isPageStep) {
      const r = scrollerRectOf(node)
      bTop = Math.max(bTop, r.top)
      bBottom = Math.min(bBottom, r.bottom)
      bLeft = Math.max(bLeft, r.left)
      bRight = Math.min(bRight, r.right)
    }
    // The most of the scroller the scrollers around it can show: its own height, cut to theirs and the clear band.
    let fullH = clearBottom - clearTop
    if (!isPageStep) {
      fullH = Math.min(fullH, scrollerRectOf(node).height)
      for (let j = i + 1; j < chain.length; j++) {
        const outer = scrollerRectOf(chain[j])
        bTop = Math.max(bTop, outer.top)
        bBottom = Math.min(bBottom, outer.bottom)
        bLeft = Math.max(bLeft, outer.left)
        bRight = Math.min(bRight, outer.right)
        fullH = Math.min(fullH, outer.height)
      }
    }
    const bH = bBottom - bTop
    // A band too small to ever show the target can't help — skip outward. Nor
    // can one that shows too little of its scroller to place the target at a
    // wheel step when the scrollers around it can show more: a person scrolls
    // the list into view, then wheels it.
    const tooThin = step > 0 && !isPageStep && bH < Math.min(elRect.height + step, fullH) - 1
    if (bH < Math.min(elRect.height, 24) + 6 || (tooThin && !thin)) {
      const aim = aimTop
      if (!isPageStep) {
        const r = scrollerRectOf(node)
        aimTop = Math.min(Math.max(aimTop, r.top), Math.max(r.top, r.bottom - elRect.height))
      }
      if (bH >= Math.min(elRect.height, 24) + 6) thin = { node, aim, delta: 0, room: 0, offset: 0, band: [bTop, bBottom, bLeft, bRight] }
      else continue
    }
    const desiredTop = bTop + Math.max(0, bH - elRect.height) * arg.finishPosition
    // An iframe doc root scrolls through its own window (Gecko reports
    // scrollTop 0 on document roots).
    const frameWin = isFrameDocRoot(node) ? node.ownerDocument.defaultView! : null
    const current = isPageStep ? window.scrollY : frameWin ? frameWin.scrollY : node.scrollTop
    const maxScroll = isPageStep
      ? Math.max(0, document.documentElement.scrollHeight - vh)
      : frameWin
        ? Math.max(0, node.scrollHeight - frameWin.innerHeight)
        : Math.max(0, node.scrollHeight - node.clientHeight)
    const target = Math.max(0, Math.min(current + (thin?.node === node ? thin.aim : aimTop) - desiredTop, maxScroll))
    const delta = target - current
    if (thin?.node === node) {
      thin = { ...thin, delta, room: delta > 0 ? maxScroll - current : current, offset: current }
      continue
    }
    if (Math.abs(delta) >= 1) {
      chosen = node
      chosenDelta = delta
      chosenIsPage = isPageStep
      chosenRoom = delta > 0 ? maxScroll - current : current
      chosenOffset = current
      hoverTop = bTop
      hoverBottom = bBottom
      hoverLeft = bLeft
      hoverRight = bRight
      break
    }
  }
  if (!chosen && thin && Math.abs(thin.delta) >= 1) {
    // Nothing around the thin scroller shows more of it: it is wheeled where it shows.
    chosen = thin.node
    chosenDelta = thin.delta
    chosenRoom = thin.room
    chosenOffset = thin.offset
    ;[hoverTop, hoverBottom, hoverLeft, hoverRight] = thin.band
  }

  // Hover: the NEAREST point to the cursor from which a wheel actually
  // reaches the chosen scroller. Humans scroll from wherever the mouse
  // sits and nudge toward a gutter when an inner scroller (open dropdown
  // list, overflowing textarea) would swallow the wheel — so probe small
  // lateral offsets first, then small vertical ones. For a container the
  // walk up from the hit must MEET the scroller: a point over a fixed
  // footer never scrolls the container behind it. The hover stays inside
  // the scroller's visible band ∩ clear band, never over a pinned bar.
  const clampHX = (x: number) =>
    Math.min(Math.max(x, Math.max(hoverLeft + 5, viewLeft + 5)), Math.min(hoverRight - 5, viewRight - 5))
  const clampHY = (y: number) =>
    Math.min(Math.max(y, Math.max(hoverTop + 5, viewTop + 5)), Math.min(hoverBottom - 5, viewBottom - 5))
  // Wheel routing matches Chromium: a wheel is consumed by the nearest
  // scrollable ancestor that can still MOVE in the wheel's direction, and
  // bubbles past one already at its limit. Treating every overflow:auto
  // wrapper as a trap (the old probe) nudged the cursor sideways on
  // layouts full of decorative scroll wrappers even though the wheel
  // would have landed fine where it sat.
  const consumesWheel = (n: Element): boolean => {
    // A focused number or range input steps its value under the wheel instead
    // of scrolling (one wheel cleared a typed GPA, and the page never moved).
    if (n.tagName === 'INPUT' && n === (n.getRootNode() as Document | ShadowRoot).activeElement && /^(number|range)$/.test((n as HTMLInputElement).type)) return true
    if (isFrameDocRoot(n)) {
      // A wheel over a scrollable iframe doc is consumed by the frame's
      // window until it hits its limit, then bubbles to the host.
      const w = n.ownerDocument.defaultView!
      return chosenDelta > 0
        ? w.scrollY + w.innerHeight < n.scrollHeight - 1
        : w.scrollY > 1
    }
    const st = styleOf(n)
    // A box that hides its overflow takes the wheel only through the page's
    // handler, which the walk reaches as the chosen scroller.
    if (st.overflowY !== 'auto' && st.overflowY !== 'scroll') return false
    if (n.scrollHeight <= n.clientHeight + 1) return false
    return chosenDelta > 0
      ? n.scrollTop + n.clientHeight < n.scrollHeight - 1
      : n.scrollTop > 1
  }
  const wheelReaches = (x: number, y: number): boolean => {
    const hit = hitAtPoint(x, y)
    if (!hit) return chosenIsPage
    let n: Element | null = hit
    while (n && n !== document.documentElement && n !== document.body) {
      if (!chosenIsPage && n === chosen) return true
      if (consumesWheel(n)) return false
      n = stepUp(n)
    }
    return chosenIsPage
  }
  let hoverX = clampHX(arg.fromX)
  let hoverY = clampHY(arg.fromY)
  if (chosen) {
    // Equal-distance probes break toward the side with more gutter room,
    // so asymmetric layouts don't accumulate a systematic drift from a
    // fixed left-first order.
    const roomLeft = arg.fromX - Math.max(hoverLeft + 5, viewLeft + 5)
    const roomRight = Math.min(hoverRight - 5, viewRight - 5) - arg.fromX
    const lateral =
      roomRight > roomLeft
        ? [0, 60, -60, 120, -120, 200, -200]
        : [0, -60, 60, -120, 120, -200, 200]
    const baseY = hoverY
    probe: for (const dy of [0, -40, 40, -90, 90]) {
      const y = clampHY(baseY + dy)
      for (const dx of lateral) {
        const x = clampHX(arg.fromX + dx)
        if (wheelReaches(x, y)) {
          hoverX = x
          hoverY = y
          break probe
        }
      }
    }
  }
  // Where an element is in the document: its child index under each parent, up through shadow hosts ('s') and
  // frame elements ('f'). Read from the page as it is; nothing is written to it.
  const placeOf = (n: Element): string => {
    const at: string[] = []
    for (let c: Element | null = n; c; ) {
      const p: Element | null = c.parentElement
      if (p) {
        at.push(String(Array.prototype.indexOf.call(p.children, c)))
        c = p
        continue
      }
      const r = c.getRootNode() as ShadowRoot | Document
      if ((r as ShadowRoot).host) {
        at.push('s')
        c = (r as ShadowRoot).host
        continue
      }
      let fe: Element | null = null
      try {
        fe = ((r as Document).defaultView?.frameElement as Element | null) ?? null
      } catch {
        fe = null
      }
      if (!fe) break
      at.push('f')
      c = fe
    }
    return at.reverse().join('/')
  }
  return {
    inView,
    deltaY: chosenDelta,
    hoverX,
    hoverY,
    isPage: chosenIsPage,
    scroller: chosen == null ? '' : chosenIsPage ? 'page' : placeOf(chosen),
    room: chosenRoom,
    offset: chosenOffset,
    wheelOnly: chosen != null && wheelOnly.includes(chosen),
    region,
    box: { x: elRect.x, y: elRect.y, width: elRect.width, height: elRect.height },
    borders: [parseInt(elStyle.borderLeftWidth, 10), parseInt(elStyle.borderTopWidth, 10)],
  }
}

/**
 * Container-aware scroll plan. One pass computes:
 *
 *  - the CLEAR BAND: the viewport minus pinned (fixed/sticky) top/bottom bars,
 *    probed at the target's column — a target behind a sticky action footer is
 *    only reachable inside this band, so all positioning targets it rather
 *    than raw viewport fractions (finishPosition·vh lands exactly on a 50vh
 *    footer's edge);
 *  - the CHOSEN SCROLLER: the innermost scrollable ancestor that can actually
 *    MOVE the target toward finishPosition inside its own visible band. An
 *    exhausted scroller (a top-anchored first option in a list already at
 *    scrollTop 0) yields delta 0 and we ESCALATE to the next ancestor up the
 *    chain, ending at the page. A position:fixed ancestor caps the chain:
 *    window scroll cannot move anything inside it, so such targets are only
 *    ever revealed by scrolling their own containers (via wheel over them).
 *    A box that hides its overflow and cuts the target off is a scroller too:
 *    a person hovers the list and turns the wheel, which only the page's own
 *    handler can scroll (`wheelOnly`);
 *  - the CLICK REGION: the target's on-screen clip (element ∩ scroller rects
 *    ∩ clear band), with occlusion judged across the region — not just the
 *    center point, which passed for targets straddling a footer edge.
 *
 * Self-contained so it can be serialized into the page: pass it to an
 * `evaluate` with the target element, e.g. Playwright's
 * `handle.evaluate(SCROLL_PLAN_JS, args)`. Null when the element is not visible.
 *
 * A plan sees only its own window and the same-origin frames in it. For a
 * target in a frame, `clip` says what shows of that window, so a target the
 * frame's own box (or a frame around that) cuts off is not in view, and a
 * plan for the frame element with `part` scrolls the window the frame is in.
 *
 * Coordinates are those of the window the plan runs in. That window is
 * `document.defaultView`, never `window`: in an isolated world `window` may be
 * the world's own global, which no element's `defaultView` is.
 */
export const SCROLL_PLAN_JS: (el: HTMLElement, arg: ScrollPlanArgs) => ScrollPlan | null = Object.defineProperty(
  (el: HTMLElement, arg: ScrollPlanArgs): ScrollPlan | null => planScroll(el, arg, HIT_TEST_JS, DRAWN_PARENT_JS),
  // What a driver sends the page is the function's text: the plan with the hit test and the climb written into it.
  // Made from the functions' text, so no code is compiled from a string here or in the page (a strict CSP allows it).
  'toString',
  { value: () => `(el, arg) => (${planScroll})(el, arg, ${HIT_TEST_JS}, ${DRAWN_PARENT_JS})` },
)
