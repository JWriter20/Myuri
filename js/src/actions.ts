/**
 * Smart actions: clicking, scrolling and typing as a person does, on any host.
 *
 * {@link Actions} owns the timing and motion of every input, and the decisions
 * around a click: scroll the element into view, choose a point a person would,
 * check that a press there reaches the element, and try again when it does
 * not. The host owns the shape of each event: it sends a move, press or key
 * however its browser takes them. The Python package has the same actions,
 * with the same draws from the same stream.
 *
 * The parts ({@link PARTS}) are the steps an action is built from. Pass
 * `parts` to replace any of them; the rest, and the actions that call them,
 * stay myuri's. A part is called as `fn(host, ...args, { default, rng, play })`:
 *
 * - `move(x, y)`: move the cursor to (x, y).
 * - `press(button, clickCount)`: press where the cursor is.
 * - `point(box, attempt)`: the `{ x, y }` in a box to press.
 * - `reaches(target, x, y, pressing)`: why a press at (x, y) would miss
 *   `target`, or null.
 * - `intoView(target)`: scroll `target` into view: the wheel over the
 *   scroller that can move it (a nested list, one that hides its overflow
 *   and scrolls by the page's handler, a frame or the page), pass after pass
 *   while it comes closer.
 * - `wheel(dx, dy)`: turn the wheel.
 * - `type(text)` and `key(key)`: type text, or press a key or chord.
 *
 * `default(...args)` runs myuri's part (with the same arguments when given
 * none), `rng` is the action stream, and `play(steps)` plays a timeline (see
 * {@link validateSteps}).
 */

import { getRandomBoxPoint, shouldOvershoot } from './geometry.js'
import type { BoundingBox, Vector } from './math.js'
import { retryPauseMs } from './motion/click-model.js'
import { FRAME_VIEW_JS, type FrameView, HIT_TEST_JS, type HitTestArgs, SETTLE_JS, type SettleArgs } from './page-functions.js'
import { CLICK_RUN_MS, type KeyStep, MIN_TRACKPAD_DELTA, moveWith, planClick, planPoint, planPress, planType, wheelSteps, wheelStyleFor, type WheelSpec, type WheelStep } from './plan.js'
import type { Rng } from './rng.js'
import { SCROLL_EDGE, SCROLL_PAD, SCROLL_PLAN_JS, type ScrollPlan, type ScrollPlanArgs } from './scroll-plan.js'
import { type DeepPartial, type MyuriSettings, resolveSettings } from './settings.js'
import { checkOs, type Os } from './target-os.js'

export type Button = 'left' | 'right' | 'middle'

/** A timeline step; `t` is milliseconds from the start of the timeline. */
export type Step =
  | [kind: 'move', x: number, y: number, t: number]
  | [kind: 'down' | 'up', button: Button, t: number]
  | [kind: 'wheel', dx: number, dy: number, t: number]
  | [kind: 'key', key: string, action: 'down' | 'up', t: number]
  | [kind: 'text', text: string, t: number]

type Awaitable<R> = R | Promise<R>

/** What {@link Actions} drives. `T` is what the host takes as a target. */
export interface Host<T = unknown> {
  move(x: number, y: number): Awaitable<unknown>
  /** Press and release, holding the button `holdMs`; `clickCount` is the press's place in a run. */
  click(button: Button, clickCount: number, holdMs: number): Awaitable<unknown>
  down(button: Button): Awaitable<unknown>
  up(button: Button): Awaitable<unknown>
  wheel(dx: number, dy: number): Awaitable<unknown>
  keyDown(key: string): Awaitable<unknown>
  keyUp(key: string): Awaitable<unknown>
  insertText(text: string): Awaitable<unknown>
  /** Run the page function `(el, arg) => ...` on the target's element, in its own window, awaiting a promise it returns. */
  evaluate<A, R>(target: T, fn: (el: any, arg: A) => R | Promise<R>, arg: A): Awaitable<R>
  /** `[dx, dy]` from the target's window to the page, or null when the target has no element. */
  offset(target: T): Awaitable<[number, number] | null>
  /**
   * The frame elements around the target's window, innermost first, as
   * targets `evaluate` takes; none for a target in the page's own window.
   * With it, what a frame around the target cuts off is not in view: it is
   * scrolled to in the window that shows it, and a press there misses.
   * Without it, a target in a frame is taken to show wherever the page does.
   */
  frames?(target: T): Awaitable<T[]>
  /** `[width, height]` of the page. */
  viewport(): Awaitable<[number, number]>
  /** Milliseconds on a monotonic clock. */
  now(): number
  sleep(ms: number): Awaitable<unknown>
}

/** What a part is given after its arguments. */
export interface PartContext<R> {
  /** myuri's part, with the same arguments when given none. */
  default: (...args: any[]) => Promise<R>
  rng: Rng
  play: (steps: Step[]) => Promise<void>
}

/** The parts an {@link Actions} can take in place of its own. */
export interface Parts<T = unknown> {
  move?: (host: Host<T>, x: number, y: number, ctx: PartContext<void>) => Awaitable<unknown>
  press?: (host: Host<T>, button: Button, clickCount: number, ctx: PartContext<void>) => Awaitable<unknown>
  point?: (host: Host<T>, box: BoundingBox, attempt: number, ctx: PartContext<Vector>) => Awaitable<Vector>
  reaches?: (host: Host<T>, target: T, x: number, y: number, pressing: boolean, ctx: PartContext<string | null>) => Awaitable<string | null>
  intoView?: (host: Host<T>, target: T, ctx: PartContext<void>) => Awaitable<unknown>
  wheel?: (host: Host<T>, dx: number, dy: number, ctx: PartContext<void>) => Awaitable<unknown>
  type?: (host: Host<T>, text: string, ctx: PartContext<void>) => Awaitable<unknown>
  key?: (host: Host<T>, key: string, ctx: PartContext<void>) => Awaitable<unknown>
}

export const PARTS = ['move', 'press', 'point', 'reaches', 'intoView', 'wheel', 'type', 'key'] as const

/**
 * Scroll plans played without bringing the element closer before it is taken
 * as in view as far as it goes (one that moves as it scrolls needs more than
 * one). A pass that brings it closer than any before is not counted: a person
 * keeps scrolling while the target comes.
 */
export const SCROLL_PASSES = 3
/** Scroll plans played at most for one scroll into view, a safety stop for a page that keeps moving the target. */
export const SCROLL_PASSES_MAX = 12

/**
 * How a scroll is waited for to land: the element and its scroll stay the
 * same over `still` animation frames in a row; a scroll that has not moved
 * it is given `begin` frames to start; `timeout` ms is only a safety stop
 * (see `SETTLE_JS`). Frames, not a fixed pause, so a busy page is waited for
 * as long as it takes to draw.
 */
export const SETTLE_FRAMES = { still: 3, begin: 12, timeout: 1500 } as const

/** Cells a side of the grid the target's visible part is looked at in, for the part it is on top at. */
export const AIM_GRID = 3

/**
 * Until the wheel is calibrated, a scroll into view of more than `minPx` page
 * px turns only `share` of it first and measures how far the page moved, so
 * the rest lands where it should. A person flicks, sees how far the page went
 * and flicks again; a browser whose notch moves the page 132 px rather than
 * 100 would otherwise overshoot by a third.
 */
export const WHEEL_PROBE = { minPx: 400, share: 0.5 } as const
/** The range a learned wheel scale (wheel px per page px) is clamped to. */
export const WHEEL_SCALE_RANGE = [0.3, 3] as const

/** A wheel scale learned from `sent` wheel px moving the page `moved` px, or null when they don't say. */
export function wheelScaleFrom(sent: number, moved: number): number | null {
  if (!(Math.abs(sent) > 10 && Math.abs(moved) > 10) || Math.sign(sent) !== Math.sign(moved)) return null
  return Math.min(WHEEL_SCALE_RANGE[1], Math.max(WHEEL_SCALE_RANGE[0], Math.round((sent / moved) * 100) / 100))
}

const BUTTONS: Button[] = ['left', 'right', 'middle']

/** A click could not reach its element; the message says why. */
export class Missed extends Error {
  override name = 'Missed'
}

/** A scroll plan, in page px. */
export type Measured = ScrollPlan & {
  /** The target is in a frame, out of view, and no wheel in its window or one around it scrolls it into view. */
  cutOff?: boolean
  /** The frame around the target whose window's scroller was chosen, outermost 0; none for the target's own window. */
  window?: number
}

/** Why a click misses a target that is `cutOff` with nothing of it showing. */
export const CUT_OFF =
  'element is outside the visible part of its frame and no wheel can scroll it into view (a humanized action only does what real input can; Playwright scrolls from script with humanize off)'

/** A frame around a target: where the window holding the frame element is on the page, and the frame's own window and what shows of it, in page px. */
interface Around<T> extends FrameView {
  frame: T
  x: number
  y: number
}

const shifted = (r: BoundingBox, dx: number, dy: number): BoundingBox => ({ ...r, x: r.x + dx, y: r.y + dy })
/** What two boxes share; a width or height of 0 or less when they share nothing. */
const common = (a: BoundingBox, b: BoundingBox): BoundingBox => {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  return { x, y, width: Math.min(a.x + a.width, b.x + b.width) - x, height: Math.min(a.y + a.height, b.y + b.height) - y }
}
/** The least width and height (px) of a part to press, as SCROLL_PLAN_JS takes for its region. */
const USABLE = 6
const usable = (r: BoundingBox): boolean => r.width >= USABLE && r.height >= USABLE

/** Options for {@link Actions}. */
export interface ActionsOptions<T> {
  /** The OS the browser claims. */
  os?: Os
  settings?: DeepPartial<MyuriSettings>
  /** What the wheel is; defaults to `settings.scroll.device`. */
  device?: 'mouse' | 'trackpad'
  parts?: Parts<T>
}

/** Options for {@link Actions.click}. */
export interface ClickOptions {
  button?: Button
  clickCount?: number
  modifiers?: string[]
  /** A point from the element's padding box, as Playwright takes it. */
  position?: { x: number; y: number }
  force?: boolean
  press?: boolean
  /** ms; 0 or undefined: no limit. */
  timeout?: number
  attempts?: number
}

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/**
 * The steps of a timeline as `[kind, values, t]`, or an Error naming the first
 * bad step. Nothing is played unless every step is valid.
 *
 *     ['move', x, y, t]   ['down', button, t]   ['up', button, t]
 *     ['wheel', dx, dy, t]   ['key', key, 'down' | 'up', t]   ['text', text, t]
 *
 * t is milliseconds from the start of the timeline, non-decreasing.
 */
export function validateSteps(steps: unknown): [Step[0], any[], number][] {
  if (typeof steps === 'string' || typeof (steps as Iterable<unknown>)?.[Symbol.iterator] !== 'function')
    throw new Error(`play() takes a list of steps, got ${JSON.stringify(steps)}`)
  const arities: Record<Step[0], number> = { move: 3, down: 2, up: 2, wheel: 3, key: 3, text: 2 }
  const plan: [Step[0], any[], number][] = []
  let last = 0
  let i = -1
  for (const step of steps as Iterable<unknown>) {
    i += 1
    const bad = (why: string) => new Error(`play() step ${i} ${JSON.stringify(step)}: ${why}`)
    if (!Array.isArray(step) || typeof step[0] !== 'string') throw bad('a step is an array such as ["move", x, y, t]')
    const [kind, ...args] = step as [Step[0], ...any[]]
    if (!Object.hasOwn(arities, kind)) throw bad('the kind must be move, down, up, wheel, key or text')
    if (args.length !== arities[kind]) throw bad(`${kind} takes ${arities[kind]} values after the kind`)
    const t = args[args.length - 1]
    const values = args.slice(0, -1)
    if (!isNumber(t) || t < 0) throw bad('t must be a finite number of milliseconds, at least 0')
    if (t < last) throw bad(`t goes back in time (${t} after ${last})`)
    last = t
    if ((kind === 'move' || kind === 'wheel') && !values.every(isNumber)) throw bad(`${kind} takes finite numbers`)
    if ((kind === 'down' || kind === 'up') && !BUTTONS.includes(values[0])) throw bad(`the button must be one of ${BUTTONS.join(', ')}`)
    if (kind === 'key' && (typeof values[0] !== 'string' || !values[0] || !['down', 'up'].includes(values[1])))
      throw bad('key takes a key name and "down" or "up"')
    if (kind === 'text' && typeof values[0] !== 'string') throw bad('text takes a string')
    plan.push([kind, values, t])
  }
  return plan
}

const keySteps = (steps: KeyStep[]): Step[] =>
  steps.map(([t, action, key]) => (action === 'insert' ? ['text', key, t] : ['key', key, action, t]))

/**
 * The smart actions on one host, for a person on `os` (the OS the browser
 * claims). `rng` is the random stream every draw comes from, so one seed
 * replays the same actions.
 *
 * The tuning fields apply to the actions that follow: `moveSpeed` (a
 * multiplier), `overshootThreshold` (px; a longer move overshoots and
 * corrects), `holdMs` (a fixed hold for each press), `finishPosition` (where a
 * scroll leaves the element), `speedFactor` and `speedIrregularity` (the
 * scroll's) and `scrollPasses`. All but `holdMs` and `scrollPasses` start
 * from `settings`.
 */
export class Actions<T = unknown> {
  readonly host: Host<T>
  readonly rng: Rng
  readonly os: Os | undefined
  readonly settings: MyuriSettings
  readonly device: 'mouse' | 'trackpad'
  readonly parts: Parts<T>
  moveSpeed: number
  overshootThreshold: number
  holdMs: number | undefined = undefined
  finishPosition: number
  speedFactor: number
  speedIrregularity: number
  scrollPasses = SCROLL_PASSES
  /**
   * Wheel px per page px, read from each scroll into view (browsers, drivers
   * and DPRs move the page more or less than a delta asks); null until the
   * first. The default wheel part divides by it, and sizes a flick's notches
   * so it covers the page px a recorded one does.
   */
  wheelScale: number | null = null
  /** Wheel px the default wheel part last sent; NaN when a replaced part sent them. */
  protected wheelSent = NaN
  /** Where the cursor is, in page px; null until known. Before the first move it is only where the person's hand is taken to be. */
  cursor: Vector | null = null
  protected placed = false
  protected movedAt = -Infinity
  protected releasedAt = -Infinity

  constructor(host: Host<T>, rng: Rng, options: ActionsOptions<T> = {}) {
    checkOs(options.os)
    const unknown = Object.keys(options.parts ?? {}).filter((k) => !(PARTS as readonly string[]).includes(k)).sort()
    if (unknown.length) throw new TypeError(`myuri: '${unknown[0]}' is not a part; the parts are ${PARTS.join(', ')}`)
    const settings = resolveSettings(options.settings)
    settings.scroll.wheel = { ...settings.scroll.wheel, style: wheelStyleFor(options.os, options.settings) }
    this.host = host
    this.rng = rng
    this.os = options.os
    this.settings = settings
    this.device = options.device ?? settings.scroll.device
    this.parts = { ...options.parts }
    this.moveSpeed = settings.mouse.speedFactor
    this.overshootThreshold = settings.overshoot.threshold
    this.finishPosition = settings.scroll.finishPosition
    this.speedFactor = settings.scroll.speedFactor
    this.speedIrregularity = settings.scroll.realism.speedIrregularity
  }

  /** Record a move the host made outside these actions. */
  moved(x: number, y: number): void {
    this.cursor = { x, y }
    this.placed = true
    this.movedAt = this.host.now()
  }

  private part<R>(name: (typeof PARTS)[number], args: unknown[]): Promise<R> {
    const own = (this as any)[`default${name[0].toUpperCase()}${name.slice(1)}`].bind(this) as (...a: unknown[]) => Promise<R>
    const fn = this.parts[name] as ((...a: unknown[]) => Awaitable<R>) | undefined
    if (!fn) return own(...args)
    const ctx: PartContext<R> = {
      default: (...a) => own(...(a.length ? a : args)),
      rng: this.rng,
      play: (steps) => this.play(steps),
    }
    return Promise.resolve(fn(this.host, ...args, ctx))
  }

  private async wait(ms: number): Promise<void> {
    if (ms > 0) await this.host.sleep(ms)
  }

  private async here(): Promise<Vector> {
    if (!this.cursor) {
      const [width, height] = await this.host.viewport()
      this.cursor = { x: this.rng() * width, y: this.rng() * height }
    }
    return this.cursor
  }

  // ---- actions --------------------------------------------------------------

  /** Play a timeline, each step at its time from the start; a late step delays only itself. */
  async play(steps: Step[]): Promise<void> {
    const host = this.host
    const timeline = validateSteps(steps)
    const start = host.now()
    for (const [kind, values, t] of timeline) {
      // A timer may fire early, so wait until the step is due.
      for (let ms = start + t - host.now(); ms > 0; ms = start + t - host.now()) await host.sleep(ms)
      if (kind === 'move') {
        await host.move(values[0], values[1])
        this.moved(values[0], values[1])
      } else if (kind === 'down') await host.down(values[0])
      else if (kind === 'up') {
        await host.up(values[0])
        this.releasedAt = host.now()
      } else if (kind === 'wheel') await host.wheel(values[0], values[1])
      else if (kind === 'key') await (values[1] === 'down' ? host.keyDown(values[0]) : host.keyUp(values[0]))
      else await host.insertText(values[0])
    }
  }

  /** Move the cursor to (x, y). */
  move(x: number, y: number): Promise<void> {
    return this.part('move', [x, y])
  }

  /** Press where the cursor is, `clickCount` times, holding `modifiers`. */
  async press(button: Button = 'left', clickCount = 1, modifiers: string[] = []): Promise<void> {
    const held: string[] = []
    try {
      for (const key of modifiers) {
        await this.host.keyDown(key)
        held.push(key)
      }
      await this.part('press', [button, clickCount])
      this.releasedAt = this.host.now()
    } finally {
      for (const key of held.reverse()) await this.host.keyUp(key)
    }
  }

  /** Move to (x, y) and press there. */
  async clickAt(x: number, y: number, button: Button = 'left', clickCount = 1): Promise<void> {
    await this.part('move', [x, y])
    await this.press(button, clickCount)
  }

  /** Scroll `dy` px down, then `dx` px right. */
  wheel(dx: number, dy: number): Promise<void> {
    return this.part('wheel', [dx, dy])
  }

  /** Type `text` into what has focus. */
  type(text: string): Promise<void> {
    return this.part('type', [text])
  }

  /** Press a key or chord in Playwright's notation ('Enter', 'Control+a'). */
  key(key: string): Promise<void> {
    return this.part('key', [key])
  }

  /** Scroll `target` into view with the wheel. */
  intoView(target: T): Promise<void> {
    this.listsStill = false
    return this.part('intoView', [target])
  }

  /**
   * The frames around `target`, outermost first (`FRAME_VIEW_JS`); none on a
   * host that does not say. `page` is the page's viewport, which `clip` is
   * then also cut to.
   */
  private async around(target: T, page: BoundingBox | null = null): Promise<Around<T>[]> {
    const frames = (await this.host.frames?.(target)) ?? []
    const around: Around<T>[] = []
    let x = 0
    let y = 0
    let shown = page
    for (const frame of [...frames].reverse()) {
      const view = await this.host.evaluate<BoundingBox | null, FrameView>(frame, FRAME_VIEW_JS, shown && shifted(shown, -x, -y))
      const here: Around<T> = { ...view, frame, x, y, box: shifted(view.box, x, y), clip: shifted(view.clip, x, y) }
      around.push(here)
      x = here.box.x
      y = here.box.y
      shown = here.clip
    }
    return around
  }

  /**
   * The scroll plan of `target` in page px (`SCROLL_PLAN_JS`), or null when it
   * is not visible. When nothing in the target's own window brings it into
   * view, the scroll is that of the nearest window around it that does.
   */
  async measure(target: T): Promise<Measured | null> {
    const offset = await this.host.offset(target)
    if (!offset) return null
    const [dx, dy] = offset
    const here = await this.here()
    const [width, height] = await this.host.viewport()
    const around = await this.around(target, { x: 0, y: 0, width, height })
    const step = this.wheelStep()
    // A plan in the window at (x, y) on the page, which is that of the frame `of`.
    const args = (x: number, y: number, of?: Around<T>, part?: BoundingBox): ScrollPlanArgs => ({
      finishPosition: this.finishPosition,
      pad: SCROLL_PAD,
      edge: SCROLL_EDGE,
      step,
      fromX: here.x - x,
      fromY: here.y - y,
      page: { x: -x, y: -y, width, height },
      ...(of && { clip: shifted(of.clip, -x, -y), still: !of.scrolls }),
      ...(part && { part: shifted(part, -x, -y) }),
      ...(this.listsStill && { lists: false }),
    })
    const own = await this.host.evaluate<ScrollPlanArgs, ScrollPlan | null>(target, SCROLL_PLAN_JS, args(dx, dy, around.at(-1)))
    if (!own) return null
    const plan: Measured = {
      ...own,
      hoverX: own.hoverX + dx,
      hoverY: own.hoverY + dy,
      region: own.region && shifted(own.region, dx, dy),
      box: shifted(own.box, dx, dy),
    }
    const last = around.at(-1)
    if (!last) return plan
    // A wheel moves the target up or down, so the columns the frames show stay
    // as they are: a target outside of them is not scrolled for, in any window.
    const narrow = !plan.inView && common(plan.box, last.clip).width < USABLE
    if (!narrow && (plan.inView || Math.abs(plan.deltaY) >= 1)) return plan
    // Each window around the target, for the part of the target the frames
    // inside it show at all: what a frame cuts off, only its own scroll shows.
    let part = plan.box
    for (let i = around.length - 1; i >= 0; i--) {
      const { frame, x, y, box } = around[i]
      part = common(part, box)
      if (!(part.width > 0 && part.height > 0)) break
      if (narrow) continue
      const outer = await this.host.evaluate<ScrollPlanArgs, ScrollPlan | null>(frame, SCROLL_PLAN_JS, args(x, y, around[i - 1], part))
      if (outer && !outer.inView && Math.abs(outer.deltaY) >= 1)
        return { ...plan, deltaY: outer.deltaY, hoverX: outer.hoverX + x, hoverY: outer.hoverY + y, isPage: outer.isPage, scroller: outer.scroller, window: i, room: outer.room, wheelOnly: outer.wheelOnly, offset: outer.offset }
    }
    // Cut off: a frame's window leaves no part of the target to press, or what
    // is around a frame clips it where the page itself would show it.
    const cutOff = !usable(part) || (!usable(common(plan.box, last.clip)) && usable(common(plan.box, { x: 0, y: 0, width, height })))
    return { ...plan, ...(narrow && { deltaY: 0 }), ...(cutOff && { cutOff }) }
  }

  /**
   * Scroll `target` into view, move onto it and press, as a person does.
   * Without `position`, the point is chosen in the element's visible part,
   * where the element is on top (not under a caption or bar drawn over part
   * of it). Unless `force`, the press must reach the element: it is checked
   * once the cursor is there, and again just before the button goes down,
   * since a scroll still landing or a page moving the target can carry it
   * off the pointer meanwhile. A miss is tried again once the target has
   * settled and the person has looked again (`retryPauseMs`), measuring and
   * aiming anew, until `attempts` tries or `timeout` ms, then throws
   * {@link Missed}. With `press: false` the cursor stops on the element.
   */
  async click(target: T, options: ClickOptions = {}): Promise<void> {
    // What one click learned of the lists it wheeled is not kept for later measures.
    try {
      await this.clickOnce(target, options)
    } finally {
      this.listsStill = false
    }
  }

  private async clickOnce(target: T, options: ClickOptions): Promise<void> {
    const { button = 'left', clickCount = 1, modifiers = [], position, force = false, press = true, timeout, attempts } = options
    const host = this.host
    const deadline = timeout ? host.now() + timeout : Infinity
    this.listsStill = false
    for (let attempt = 0; ; attempt++) {
      try {
        await this.part('intoView', [target])
        const plan = await this.measure(target)
        if (!plan) throw new Missed('element is not visible')
        let p: Vector
        if (position) {
          const [left, top] = plan.borders
          p = { x: plan.box.x + left + position.x, y: plan.box.y + top + position.y }
        } else if (!plan.region) throw new Missed(plan.cutOff ? CUT_OFF : 'element is outside of the viewport or covered')
        else {
          p = await this.part<Vector>('point', [plan.region, attempt])
          if (!force) p = await this.aim(target, plan.region, p, attempt, press)
        }
        await this.part('move', [p.x, p.y])
        if (!force) {
          const at = this.placed && this.cursor ? this.cursor : p
          const reason = await this.part<string | null>('reaches', [target, at.x, at.y, press])
          if (reason) throw new Missed(reason)
        }
        if (press) {
          // Checked again at the press, where the cursor is then.
          this.atPress = force
            ? null
            : () => {
                const at = this.placed && this.cursor ? this.cursor : p
                return this.part<string | null>('reaches', [target, at.x, at.y, true])
              }
          try {
            await this.press(button, clickCount, modifiers)
          } finally {
            this.atPress = null
          }
        }
        return
      } catch (e) {
        if (!(e instanceof Missed) || (attempts !== undefined && attempt + 1 >= attempts) || host.now() >= deadline) throw e
        // Wait for the target to stop moving, then look again before aiming anew.
        await this.landed(target, null)
        await this.wait(retryPauseMs(this.rng))
      }
    }
  }

  /** A wheel over a list that hides its overflow moved nothing during this click: such lists are not scrollers. */
  protected listsStill = false

  /** A check run just before the button goes down; a reason is a miss. Set by {@link click} for its press. */
  protected atPress: (() => Promise<string | null>) | null = null

  /**
   * The point to move to: `p`, or, when the target is not on top at `p` (a
   * caption or bar is drawn over that part of it), one in the part a person
   * can see: the region is looked at in an {@link AIM_GRID}-by-AIM_GRID grid,
   * and the point is chosen in the clear cell nearest `p`. When no cell is
   * clear, `p`: the check once the cursor is there decides.
   */
  private async aim(target: T, region: BoundingBox, p: Vector, attempt: number, press: boolean): Promise<Vector> {
    const reaches = (q: Vector) => this.part<string | null>('reaches', [target, q.x, q.y, press])
    const first = await reaches(p)
    // A disabled target is not on top anywhere else either.
    if (!first || first === 'element is not enabled') return p
    const w = region.width / AIM_GRID
    const h = region.height / AIM_GRID
    let best: BoundingBox | null = null
    let bestDistance = Infinity
    for (let i = 0; i < AIM_GRID; i++) {
      for (let j = 0; j < AIM_GRID; j++) {
        const cell = { x: region.x + i * w, y: region.y + j * h, width: w, height: h }
        const c = { x: cell.x + w / 2, y: cell.y + h / 2 }
        const distance = Math.hypot(c.x - p.x, c.y - p.y)
        if (distance < bestDistance && !(await reaches(c))) {
          best = cell
          bestDistance = distance
        }
      }
    }
    if (!best) return p
    const q = await this.part<Vector>('point', [best, attempt + 1])
    // The cell's middle is clear; a point near its edge may not be.
    return (await reaches(q)) ? { x: best.x + w / 2, y: best.y + h / 2 } : q
  }

  // ---- default parts ----------------------------------------------------------

  protected async defaultMove(x: number, y: number): Promise<void> {
    const [width, height] = await this.host.viewport()
    const settle = (p: Vector): Vector => ({
      x: Math.min(Math.max(Math.round(p.x), 0), width - 1),
      y: Math.min(Math.max(Math.round(p.y), 0), height - 1),
    })
    const end = settle({ x, y })
    if (this.placed && this.cursor?.x === end.x && this.cursor.y === end.y) return
    const start = await this.here()
    const points = moveWith(
      start,
      end,
      this.rng,
      { moveSpeed: this.moveSpeed, overshoot: shouldOvershoot(start, end, this.overshootThreshold), settings: this.settings.overshoot },
      settle,
    )
    const steps: Step[] = []
    let last = this.placed ? this.cursor : null
    for (const p of points) {
      const pos = settle(p)
      // Only macOS reports a mouse that has not left its pixel; elsewhere it sends nothing.
      if (last && pos.x === last.x && pos.y === last.y && this.os !== 'macos') continue
      steps.push(['move', pos.x, pos.y, p.t])
      last = pos
    }
    await this.play(steps)
  }

  protected async defaultPress(button: Button, clickCount: number): Promise<void> {
    const host = this.host
    const now = host.now()
    const resting = this.movedAt < this.releasedAt
    const since = resting ? now - this.releasedAt : undefined
    const planned = planClick(this.rng, { os: this.os, clickCount, sinceReleaseMs: since })
    await this.wait(resting ? planned.dwellMs : this.movedAt + planned.dwellMs - now)
    // The target may have moved off the pointer while the hand rested.
    const reason = this.atPress ? await this.atPress() : null
    if (reason) throw new Missed(reason)
    // A press continuing a run is the run's next click.
    const first = since !== undefined && since < CLICK_RUN_MS ? 2 : 1
    const presses = planned.presses
    for (const [i, [down, up]] of presses.entries()) {
      if (i) await this.wait(down - presses[i - 1][1])
      await host.click(button, first + i, this.holdMs ?? up - down)
    }
  }

  protected async defaultPoint(box: BoundingBox, attempt: number): Promise<Vector> {
    const here = await this.here()
    // Another attempt aims somewhere new, not again where the last one missed.
    return attempt === 0 ? planPoint(box, this.rng, { start: here }) : getRandomBoxPoint(box, undefined, here, undefined, this.rng)
  }

  protected async defaultReaches(target: T, x: number, y: number, pressing: boolean): Promise<string | null> {
    const offset = await this.host.offset(target)
    if (!offset) return 'element is not visible'
    // A press reaches the target's window through every frame around it: one
    // that cuts the point off, or is covered there, leaves it to what is behind.
    for (const { frame, x: fx, y: fy } of await this.around(target)) {
      const reason = await this.host.evaluate<HitTestArgs | null, string | null>(frame, HIT_TEST_JS, { x: x - fx, y: y - fy, pressing: false })
      if (reason) return reason
    }
    return await this.host.evaluate<HitTestArgs | null, string | null>(target, HIT_TEST_JS, {
      x: x - offset[0],
      y: y - offset[1],
      pressing,
    })
  }

  protected async defaultIntoView(target: T): Promise<void> {
    let probed = false
    let closest = Infinity
    let wheeled: string | null = null
    for (let idle = 0, passes = 0; passes < SCROLL_PASSES_MAX; passes++) {
      const plan = await this.measure(target)
      if (!plan || plan.inView || Math.abs(plan.deltaY) < 1) return
      // A pass that brought the target closer than ever is progress, and the probe is a person's first flick:
      // neither counts against the passes; the passes that did not bring it closer do.
      const distance = Math.abs(plan.deltaY)
      if (distance >= closest && ++idle >= this.scrollPasses) return
      closest = Math.min(closest, distance)
      // Over the scroller the plan chose, so the wheel scrolls it.
      await this.part('move', [plan.hoverX, plan.hoverY])
      // A scroller other than the one the last pass wheeled, which that scroll brought into view: the person looks
      // at it before turning the wheel over it. A wheel straight after the move would still go to the last scroller
      // (Firefox keeps a wheel transaction on it until the pointer has rested on the new one).
      const scroller = `${plan.window ?? ''}:${plan.scroller}`
      if (wheeled != null && scroller !== wheeled) await this.wait(retryPauseMs(this.rng))
      wheeled = scroller
      const probe: boolean = !probed && this.wheelScale == null && Math.abs(plan.deltaY) > WHEEL_PROBE.minPx
      probed ||= probe
      this.wheelSent = NaN
      await this.part('wheel', [0, probe ? plan.deltaY * WHEEL_PROBE.share : plan.deltaY])
      await this.landed(target, plan.box)
      if (plan.wheelOnly) {
        // A list that hides its overflow and did not scroll has no wheel handler: nothing scrolls it, and it is
        // not tried again for this click.
        const after = await this.measure(target)
        if (after?.wheelOnly && after.offset === plan.offset) {
          this.listsStill = true
          return
        }
      }
      // The target moves up the page as the page scrolls down. A scroller
      // that ran out (no move left in the plan) may have cut the scroll short.
      // Read after every scroll, not only the first: a browser that stalls
      // mid-scroll looks landed with part of the scroll still to come, and a
      // scale read then is too high. Kept, at 2 or more it makes every later
      // scroll overshoot by more than it corrects, and the target never lands.
      // A scroll that ran into its scroller's limit moved what room there was,
      // whatever the wheel asked for: the scale is at most what it reads, so
      // it may lower the scale (one read at a stall swings the scroller from
      // limit to limit) and never raises or sets it. A page's own wheel
      // handler (a list that hides its overflow) scrolls by its own measure,
      // which says nothing of the wheel.
      if (!plan.wheelOnly) {
        const after = await this.measure(target)
        const moved = after ? plan.box.y - after.box.y : 0
        const read = after && Math.abs(after.deltaY) >= 1 ? wheelScaleFrom(this.wheelSent, moved) : null
        const atLimit = plan.room != null && Math.abs(moved) >= plan.room - 1
        if (read != null && (!atLimit || (this.wheelScale != null && read < this.wheelScale))) this.wheelScale = read
      }
      // The rest of a probe's scroll is still to come, so the next pass is measured afresh.
      if (probe) closest = Infinity
    }
  }

  /**
   * Wait until the element stops moving, as a person waits for a scroll to
   * land before aiming (`SETTLE_FRAMES`). `from` is its box, in page px,
   * before the input that moves it; the frames around it are waited for too.
   * Resolves with its box in page px, or null when it is gone.
   */
  protected async landed(target: T, from: BoundingBox | null): Promise<BoundingBox | null> {
    const offset = await this.host.offset(target)
    if (!offset) return null
    const [dx, dy] = offset
    const box = await this.host.evaluate<SettleArgs, BoundingBox | null>(target, SETTLE_JS, {
      ...SETTLE_FRAMES,
      from: from && { ...from, x: from.x - dx, y: from.y - dy },
    })
    // A page function sees only its own window: a window around it that scrolls moves the frame it is in.
    for (const frame of (await this.host.frames?.(target)) ?? [])
      await this.host.evaluate<SettleArgs, BoundingBox | null>(frame, SETTLE_JS, { ...SETTLE_FRAMES, from: null })
    return box && { ...box, x: box.x + dx, y: box.y + dy }
  }

  /** How the wheel turns for the scroll under way. */
  protected wheelSpec(): WheelSpec {
    return {
      device: this.device,
      wheel: this.settings.scroll.wheel,
      speedIrregularity: this.speedIrregularity,
      speedFactor: this.speedFactor,
      strokeScale: this.wheelScale ?? 1,
    }
  }

  /** Page px the least wheel event moves: a notch, a line on macOS, or a trackpad's least delta. */
  protected wheelStep(): number {
    const { style, pxPerLine, pxPerNotch } = this.settings.scroll.wheel
    const unit = this.device === 'mouse' ? (style === 'macos' ? pxPerLine : pxPerNotch) : MIN_TRACKPAD_DELTA
    return unit / (this.wheelScale ?? 1)
  }

  /**
   * The wheel steps for a scroll of (`dx`, `dy`) page px, with the wheel px
   * they send. No event carries a screen: at most the viewport less a notch.
   */
  protected async wheelPlan(dx: number, dy: number): Promise<{ steps: WheelStep[]; sent: number }> {
    const m = this.wheelScale ?? 1
    const [width, height] = await this.host.viewport()
    const { style, pxPerLine, pxPerNotch } = this.settings.scroll.wheel
    const unit = style === 'macos' ? pxPerLine : pxPerNotch
    const maxDelta = { x: width * m - unit, y: height * m - unit }
    const steps = wheelSteps(dx * m, dy * m, this.rng, this.os, { ...this.wheelSpec(), maxDelta })
    return { steps, sent: steps.reduce((sum, step) => sum + (step[0] === 'wheel' ? step[2] : 0), 0) }
  }

  protected async defaultWheel(dx: number, dy: number): Promise<void> {
    const { steps, sent } = await this.wheelPlan(dx, dy)
    await this.play(steps)
    this.wheelSent = sent
  }

  protected async defaultType(text: string): Promise<void> {
    const { wpm, mistakeMultiplier, pauses } = this.settings.typing
    const steps = planType(text, this.rng, { os: this.os, wpm, mistakeMultiplier, pauses })
    await this.play(keySteps(steps))
  }

  protected async defaultKey(key: string): Promise<void> {
    await this.play(keySteps(planPress(key, this.rng, { os: this.os, wpm: this.settings.typing.wpm, pauses: this.settings.typing.pauses })))
  }
}
