import { describe, it, expect } from 'vitest'
import { Actions, CUT_OFF, Missed, SCROLL_PASSES, SETTLE_FRAMES, WHEEL_SCALE_RANGE, wheelScaleFrom, type Host, type Step } from '../src/actions.js'
import { FRAME_VIEW_JS, HIT_TEST_JS, SETTLE_JS, type FrameView, type HitTestArgs } from '../src/page-functions.js'
import { SCROLL_PLAN_JS, type ScrollPlan } from '../src/scroll-plan.js'
import { makeRng } from '../src/rng.js'

const box = { x: 100, y: 400, width: 120, height: 40 }
const inView: ScrollPlan = { inView: true, deltaY: 0, hoverX: 0, hoverY: 0, isPage: true, wheelOnly: false, region: box, box, borders: [0, 0] }
const below: ScrollPlan = { ...inView, inView: false, deltaY: 900, hoverX: 640, hoverY: 360, region: null }

type Hit = string | null | ((at: HitTestArgs) => string | null)

/**
 * A host on a virtual clock: every call is recorded with the time it was made,
 * each move takes `latency` ms, and the page answers from scripted queues (the
 * last answer repeats).
 */
class FakeHost implements Host<string> {
  t = 0
  calls: unknown[][] = []
  args: unknown[] = []
  /** Every wait asked of the host's clock, in ms. */
  sleeps: number[] = []
  constructor(
    readonly plans: (ScrollPlan | null)[] = [inView],
    readonly hits: Hit[] = [null],
    readonly latency = 0,
  ) {}
  /** Where the page leaves the element once it stops moving: the box of the plan it will measure next. */
  settled(): ScrollPlan['box'] | null {
    return this.plans[0]?.box ?? null
  }
  private next<V>(queue: V[]): V {
    return queue.length > 1 ? (queue.shift() as V) : queue[0]
  }
  move(x: number, y: number) {
    this.calls.push(['move', x, y, this.t])
    this.t += this.latency
  }
  click(button: string, clickCount: number, holdMs: number) {
    this.calls.push(['click', button, clickCount, this.t])
    this.t += holdMs
  }
  down(button: string) {
    this.calls.push(['down', button, this.t])
  }
  up(button: string) {
    this.calls.push(['up', button, this.t])
  }
  wheel(dx: number, dy: number) {
    this.calls.push(['wheel', dx, dy, this.t])
  }
  keyDown(key: string) {
    this.calls.push(['keyDown', key, this.t])
  }
  keyUp(key: string) {
    this.calls.push(['keyUp', key, this.t])
  }
  insertText(text: string) {
    this.calls.push(['insertText', text, this.t])
  }
  evaluate<A, R>(_target: string, fn: (el: any, arg: A) => R, arg?: A): R {
    this.args.push(arg)
    if (fn === (SCROLL_PLAN_JS as unknown)) return this.next(this.plans) as R
    if (fn === (HIT_TEST_JS as unknown)) {
      const hit = this.next(this.hits)
      this.calls.push(['hitTest', (arg as HitTestArgs).x, (arg as HitTestArgs).y, this.t])
      return (typeof hit === 'function' ? hit(arg as HitTestArgs) : hit) as R
    }
    if (fn === (SETTLE_JS as unknown)) {
      this.calls.push(['settle', this.t])
      return this.settled() as R
    }
    throw new Error('unexpected page function')
  }
  offset(target: string): [number, number] | null {
    return target === '#gone' ? null : [0, 0]
  }
  viewport(): [number, number] {
    return [1280, 720]
  }
  now() {
    return this.t
  }
  sleep(ms: number) {
    this.sleeps.push(ms)
    this.t += ms
  }
  kinds() {
    return this.calls.map((c) => c[0])
  }
  /** The input sent, without the page's answers. */
  inputs() {
    return this.kinds().filter((k) => k !== 'settle' && k !== 'hitTest')
  }
}

const actions = (host: FakeHost, seed = 1, options = {}) => new Actions(host, makeRng(seed), { os: 'windows', ...options })

describe('Actions.play', () => {
  it('sends each step at its time from the start, and a late step delays only itself', async () => {
    const host = new FakeHost([inView], [null], 30)
    const steps: Step[] = [
      ['move', 1, 1, 0],
      ['move', 2, 2, 10],
      ['move', 3, 3, 100],
    ]
    await actions(host).play(steps)
    expect(host.calls).toEqual([
      ['move', 1, 1, 0],
      ['move', 2, 2, 30],
      ['move', 3, 3, 100],
    ])
  })

  it('plays nothing when a step is bad', async () => {
    const host = new FakeHost()
    await expect(actions(host).play([['move', 1, 1, 5], ['move', 2, 2, 1]])).rejects.toThrow(/step 1 .*goes back in time/)
    expect(host.calls).toEqual([])
  })
})

describe('Actions.measure', () => {
  it('measures a target in a frame from its own window, and tells the plan where the page is', async () => {
    const host = new FakeHost()
    host.offset = () => [200, 150]
    const a = actions(host)
    a.moved(500, 400)
    const plan = await a.measure('#t')
    expect(host.args[0]).toMatchObject({ fromX: 300, fromY: 250, page: { x: -200, y: -150, width: 1280, height: 720 } })
    expect(plan?.box).toEqual({ ...box, x: box.x + 200, y: box.y + 150 })
  })
})

describe('Actions.click', () => {
  it('wheels an element into view over the planned point, then moves onto it and clicks once', async () => {
    const host = new FakeHost([below, inView])
    await actions(host).click('#t')
    const kinds = host.kinds()
    expect(kinds.indexOf('wheel')).toBeGreaterThan(-1)
    expect(kinds.filter((k) => k === 'click')).toHaveLength(1)
    const at = host.calls.filter((c) => c[0] === 'move').at(-1) as number[]
    expect(at[1]).toBeGreaterThanOrEqual(box.x)
    expect(at[1]).toBeLessThanOrEqual(box.x + box.width)
    expect(at[2]).toBeGreaterThanOrEqual(box.y)
    expect(at[2]).toBeLessThanOrEqual(box.y + box.height)
  })

  it("waits for the wheel's scroll to land, by the page's frames, before it aims", async () => {
    const host = new FakeHost([below, inView])
    await actions(host).click('#t')
    const kinds = host.kinds()
    const wheel = kinds.lastIndexOf('wheel')
    const settle = kinds.indexOf('settle')
    expect(settle).toBeGreaterThan(wheel)
    expect(kinds.slice(settle).filter((k) => k === 'move').length).toBeGreaterThan(0)
    // The page is asked to watch the element from where it was, frame by frame; the host's clock is not.
    expect(host.args).toContainEqual({ ...SETTLE_FRAMES, from: below.box })
    const landedAt = host.calls[settle][1] as number
    const lastWheel = host.calls[wheel][3] as number
    expect(host.t).toBeGreaterThan(landedAt)
    expect(landedAt).toBe(lastWheel)
  })

  it('aims at the part of the target that is on top, not where a caption covers it', async () => {
    // A caption covers the left half of the target.
    const covered = (at: HitTestArgs) => (at.x < box.x + box.width / 2 ? '<label> intercepts pointer events' : null)
    for (let seed = 1; seed <= 20; seed++) {
      const host = new FakeHost([inView], [covered])
      await actions(host, seed).click('#t', { attempts: 1 })
      const moves = host.calls.filter((c) => c[0] === 'move')
      expect(moves.at(-1)![1]).toBeGreaterThanOrEqual(box.x + box.width / 2)
      expect(host.kinds()).toContain('click')
      // The point was checked before the cursor went there.
      expect(host.kinds().indexOf('hitTest')).toBeLessThan(host.kinds().indexOf('move'))
    }
  })

  it('checks the target again just before the press and aims anew when it moved off the pointer', async () => {
    // On top at the aim, at the cursor, then gone from under it while the hand rested; then on top again.
    const moved = '<div> intercepts pointer events'
    const host = new FakeHost([inView], [null, null, moved, null])
    await actions(host, 4).click('#t')
    const kinds = host.kinds()
    expect(kinds.filter((k) => k === 'click')).toHaveLength(1)
    const firstPressCheck = 2
    const checks = host.calls.filter((c) => c[0] === 'hitTest')
    // The press check came after the hand rested on the target, so later than the check at the cursor.
    expect(checks[firstPressCheck][3]).toBeGreaterThan(checks[1][3] as number)
    // It missed, so the click waited for the target to settle, looked again, and moved to a new point before pressing.
    const missAt = kinds.indexOf('hitTest', kinds.indexOf('hitTest', kinds.indexOf('hitTest') + 1) + 1)
    expect(kinds.indexOf('settle', missAt)).toBeGreaterThan(missAt)
    expect(kinds.indexOf('move', missAt)).toBeGreaterThan(missAt)
    expect(kinds.indexOf('click')).toBeGreaterThan(kinds.indexOf('move', missAt))
  })

  it('tries a miss again once the target settles and a drawn look-again pause, never a fixed wait', async () => {
    const pauses = new Set<number>()
    for (let seed = 1; seed <= 5; seed++) {
      const host = new FakeHost([{ ...inView, region: null }])
      await expect(actions(host, seed).click('#t', { attempts: 4 })).rejects.toThrow(Missed)
      expect(host.kinds().filter((k) => k === 'settle')).toHaveLength(3)
      for (const ms of host.sleeps) pauses.add(ms)
      for (const ms of host.sleeps) {
        expect(ms).toBeGreaterThanOrEqual(120)
        expect(ms).toBeLessThanOrEqual(900)
      }
    }
    expect(pauses.size).toBe(15)
  })

  it('pauses as the Python package does for a seed', async () => {
    const host = new FakeHost([{ ...inView, region: null }])
    await expect(actions(host, 1).click('#t', { attempts: 4 })).rejects.toThrow(Missed)
    // python/tests/test_actions.py JS_RETRY_PAUSES
    expect(host.sleeps).toEqual([350, 246, 237])
  })

  it('throws the reason once its attempts are spent', async () => {
    const host = new FakeHost([inView], ['<div> intercepts pointer events'])
    await expect(actions(host).click('#t', { attempts: 2 })).rejects.toThrow(new Missed('<div> intercepts pointer events'))
    expect(host.kinds()).not.toContain('click')
  })

  it('stops trying at the timeout', async () => {
    const host = new FakeHost([inView], ['<div> intercepts pointer events'])
    await expect(actions(host).click('#t', { timeout: 2000 })).rejects.toThrow(Missed)
    expect(host.t).toBeGreaterThanOrEqual(2000)
    expect(host.t).toBeLessThan(2000 + 900 + 1000)
  })

  it('does not count an element that is gone as reached', async () => {
    const host = new FakeHost()
    await expect(actions(host).click('#gone', { attempts: 1 })).rejects.toThrow(/element is not visible/)
  })

  it('is deterministic for a seed', async () => {
    const a = new FakeHost([below, inView])
    const b = new FakeHost([below, inView])
    await actions(a, 9).click('#t')
    await actions(b, 9).click('#t')
    expect(a.calls).toEqual(b.calls)
  })
})

describe('parts', () => {
  it('a part replaces myuri’s and can call it through default', async () => {
    const host = new FakeHost()
    const seen: number[][] = []
    const a = actions(host, 1, {
      parts: {
        move: (_h: Host<string>, x: number, y: number, ctx: { default: () => Promise<void> }) => {
          seen.push([x, y])
          return ctx.default()
        },
      },
    })
    await a.click('#t')
    expect(seen).toHaveLength(1)
    expect(host.calls.filter((c) => c[0] === 'move').at(-1)?.slice(1, 3)).toEqual(seen[0].map(Math.round))
  })

  it('a scroll part is the scroll the click uses', async () => {
    const host = new FakeHost([below, inView])
    const scrolled: string[] = []
    // This scroll part brings the element straight into view.
    const intoView = (_h: Host<string>, target: string) => {
      scrolled.push(target)
      host.plans.shift()
    }
    await actions(host, 1, { parts: { intoView } }).click('#t')
    expect(scrolled).toEqual(['#t'])
    expect(host.kinds()).not.toContain('wheel')
  })

  it('point and reaches decide where to press and whether it lands', async () => {
    const host = new FakeHost([inView], ['would miss'])
    await actions(host, 1, {
      parts: { point: () => ({ x: 130, y: 410 }), reaches: () => null },
    }).click('#t')
    expect(host.calls.filter((c) => c[0] === 'move').at(-1)?.slice(1, 3)).toEqual([130, 410])
    expect(host.kinds()).toContain('click')
  })

  it('names the parts when one is unknown', () => {
    expect(() => actions(new FakeHost(), 1, { parts: { scroll: () => {} } })).toThrow(/'scroll' is not a part; the parts are move, press/)
  })
})

describe('Actions settings', () => {
  const elapsed = async (settings: object, act: (a: Actions<string>) => Promise<void>) => {
    let sum = 0
    for (let seed = 0; seed < 20; seed++) {
      const host = new FakeHost()
      const a = actions(host, seed, { settings })
      a.moved(10, 20)
      await act(a)
      sum += host.t
    }
    return sum / 20
  }

  it('moves, scrolls and types at the speeds in settings', async () => {
    const move = (a: Actions<string>) => a.move(800, 450)
    expect((await elapsed({ mouse: { speedFactor: 2 } }, move)) / (await elapsed({}, move))).toBeCloseTo(0.5, 1)
    const wheel = (a: Actions<string>) => a.wheel(0, 900)
    expect(await elapsed({ scroll: { speedFactor: 2 } }, wheel)).toBeCloseTo((await elapsed({}, wheel)) / 2, 6)
    const type = (a: Actions<string>) => a.type('The quick brown fox jumps over the lazy dog.')
    expect(await elapsed({ typing: { pauses: { rate: 0 } } }, type)).toBeLessThan(await elapsed({}, type))
  })

  it('scrolls the element to settings.scroll.finishPosition', async () => {
    const host = new FakeHost([below, inView])
    await actions(host, 1, { settings: { scroll: { finishPosition: 0.2 } } }).click('#t')
    expect(host.args).toContainEqual(expect.objectContaining({ finishPosition: 0.2 }))
  })
})

/**
 * A page that scrolls `ratio` px for each wheel px, as Camoufox moves 132 px
 * for a 100 px notch: the target sits at `top` in the document and wants to
 * be 300 px down the viewport.
 */
class ScrollingHost extends FakeHost {
  scrollY = 0
  peak = 0
  constructor(readonly ratio: number, readonly top = 2200) {
    super()
  }
  wheel(dx: number, dy: number) {
    super.wheel(dx, dy)
    this.scrollY += dy * this.ratio
    this.peak = Math.max(this.peak, this.scrollY)
  }
  settled() {
    return { ...box, y: this.top - this.scrollY }
  }
  evaluate<A, R>(target: string, fn: (el: any, arg: A) => R, arg?: A): R {
    if (fn !== (SCROLL_PLAN_JS as unknown)) return super.evaluate(target, fn, arg)
    const at = this.settled()
    const deltaY = at.y - 300
    return { ...below, inView: Math.abs(deltaY) < 60, deltaY, box: at, region: at } as R
  }
}

/** A tall frame that takes most of each gesture: the page moves at most `cap` px a gesture. */
class AbsorbingHost extends ScrollingHost {
  private gestureFrom = 0
  constructor(readonly cap: number, top: number) {
    super(1, top)
  }
  wheel(dx: number, dy: number) {
    super.wheel(dx, 0)
    this.scrollY = Math.max(this.gestureFrom - this.cap, Math.min(this.scrollY + dy, this.gestureFrom + this.cap))
  }
  settled() {
    // A gesture ends when its scroll lands.
    this.gestureFrom = this.scrollY
    return super.settled()
  }
}

/** A list that hides its overflow; `handler` says whether the page scrolls it by its wheel handler. */
class HiddenListHost extends FakeHost {
  scrollTop = 0
  constructor(readonly handler: boolean) {
    super()
  }
  wheel(dx: number, dy: number) {
    super.wheel(dx, dy)
    if (this.handler) this.scrollTop = Math.min(this.scrollTop + dy, 180)
  }
  settled() {
    // The 10th of ten 30 px rows in a 120 px list at y 100.
    return { x: 100, y: 370 - this.scrollTop, width: 200, height: 30 }
  }
  evaluate<A, R>(target: string, fn: (el: any, arg: A) => R, arg?: A): R {
    if (fn !== (SCROLL_PLAN_JS as unknown)) return super.evaluate(target, fn, arg)
    const at = this.settled()
    const shown = at.y >= 100 && at.y + at.height <= 220
    const plan: ScrollPlan = {
      inView: shown,
      deltaY: shown ? 0 : at.y - 190,
      hoverX: 200,
      hoverY: 160,
      isPage: false,
      wheelOnly: true,
      offset: this.scrollTop,
      region: shown ? at : null,
      box: at,
      borders: [0, 0],
    }
    return plan as R
  }
}

describe('scroll into view', () => {
  it('wheels a list that hides its overflow until its 10th row shows, then clicks it', async () => {
    const host = new HiddenListHost(true)
    const a = actions(host, 2)
    await a.click('#o10', { attempts: 1 })
    expect(host.scrollTop).toBeGreaterThan(0)
    expect(host.kinds()).toContain('click')
    // Wheel px a site's handler takes say nothing of the page's wheel.
    expect(a.wheelScale).toBeNull()
  })

  it('stops wheeling a list that hides its overflow and has no wheel handler', async () => {
    const host = new HiddenListHost(false)
    await expect(actions(host, 2).click('#o10', { attempts: 1 })).rejects.toThrow(/outside of the viewport or covered/)
    expect(host.kinds().filter((k) => k === 'settle')).toHaveLength(1)
    expect(host.kinds()).not.toContain('click')
  })

  it('keeps scrolling while the target comes closer, past the passes that would stop a stuck one', async () => {
    const host = new AbsorbingHost(400, 2600)
    const a = actions(host, 5)
    // Calibrated by an earlier scroll, so each gesture asks for the whole distance.
    a.wheelScale = 1
    await a.click('#t', { attempts: 1 })
    expect(Math.abs(host.scrollY - (host.top - 300))).toBeLessThan(60)
    expect(host.kinds().filter((k) => k === 'settle').length).toBeGreaterThan(SCROLL_PASSES + 1)
  })

  it('stops after the passes that bring the target no closer', async () => {
    const stuck = { ...below, deltaY: 500 }
    const host = new FakeHost([stuck])
    await expect(actions(host, 1).click('#t', { attempts: 1 })).rejects.toThrow(Missed)
    // A first flick probes the wheel; then SCROLL_PASSES passes, of which only the first brought it closer.
    expect(host.kinds().filter((k) => k === 'settle')).toHaveLength(SCROLL_PASSES + 1)
  })

  it('looks at a list the page scroll brought into view before wheeling it, for a drawn time', async () => {
    // The page brings the list into view, then the list is wheeled to the row (Firefox sends a wheel straight after
    // the move to the page still: applicantpro's State / Province menu).
    const page = { ...below, deltaY: 300, scroller: 'page' }
    const list = { ...below, deltaY: 200, isPage: false, hoverX: 500, hoverY: 200, scroller: '0/1/2' }
    const looks = await Promise.all([1, 2, 3].map(async (seed) => {
      // Each pass measures twice: to plan, and after the scroll.
      const host = new FakeHost([page, page, list, list, inView])
      await actions(host, seed).click('#t', { attempts: 1 })
      const wheels = host.calls.flatMap((c, i) => (c[0] === 'wheel' ? [i] : []))
      const toList = host.calls.findIndex((c) => c[0] === 'move' && c[1] === 500 && c[2] === 200)
      const lastToPage = wheels.filter((i) => i < toList).at(-1)!
      const firstToList = wheels.find((i) => i > toList)!
      expect(lastToPage).toBeLessThan(toList)
      // The pause is from the end of the move onto the list to its first wheel.
      const moveEnd = host.calls.slice(0, firstToList).filter((c) => c[0] === 'move').at(-1)![3] as number
      return (host.calls[firstToList][3] as number) - moveEnd
    }))
    for (const look of looks) expect(look).toBeGreaterThanOrEqual(120)
    // Mirrored in python/tests/test_actions.py.
    expect(looks.map(Math.round)).toEqual([195, 242, 204])
    expect(new Set(looks).size).toBe(looks.length)
  })

  it('wheels the same scroller again without a pause', async () => {
    const page = { ...below, deltaY: 300, scroller: 'page' }
    const host = new FakeHost([page, page, { ...page, hoverX: 641 }, { ...page, hoverX: 641 }, inView])
    const a = actions(host, 1)
    a.wheelScale = 1
    await a.click('#t', { attempts: 1 })
    const second = host.calls.findIndex((c) => c[0] === 'move' && c[1] === 641)
    const wheel = host.calls.findIndex((c, i) => i > second && c[0] === 'wheel')
    const moveEnd = host.calls.slice(0, wheel).filter((c) => c[0] === 'move').at(-1)![3]
    // No look: the wheel follows the move as soon as before (a look is at least 120 ms).
    expect((host.calls[wheel][3] as number) - (moveEnd as number)).toBeLessThan(20)
  })
})

describe('wheel calibration', () => {
  it('reads the wheel px a page px takes, clamped and only from a scroll the right way', () => {
    expect(wheelScaleFrom(700, 924)).toBe(0.76)
    expect(wheelScaleFrom(100, 1000)).toBe(WHEEL_SCALE_RANGE[0])
    expect(wheelScaleFrom(1000, 100)).toBe(WHEEL_SCALE_RANGE[1])
    expect(wheelScaleFrom(700, -924)).toBeNull()
    expect(wheelScaleFrom(700, 0)).toBeNull()
    expect(wheelScaleFrom(Number.NaN, 924)).toBeNull()
  })

  it('probes a long scroll with a first flick, then lands without overshooting a fast page', async () => {
    for (let seed = 1; seed <= 10; seed++) {
      const host = new ScrollingHost(1.32)
      const a = actions(host, seed)
      await a.click('#t')
      expect(a.wheelScale).toBeCloseTo(1 / 1.32, 1)
      const goal = host.top - 300
      expect(Math.abs(host.scrollY - goal)).toBeLessThan(60)
      expect(host.peak - goal).toBeLessThan(60)
    }
  })

  it('keeps the scale it read for later scrolls', async () => {
    const host = new ScrollingHost(1.32)
    const a = actions(host, 3)
    await a.click('#t')
    const scale = a.wheelScale
    host.calls.length = 0
    await a.wheel(0, 1000)
    const sent = host.calls.filter((c) => c[0] === 'wheel').reduce((s, c) => s + (c[2] as number), 0)
    expect(a.wheelScale).toBe(scale)
    expect(Math.abs(sent * 1.32 - 1000)).toBeLessThan(140)
  })
})

/**
 * A host whose target is two frames deep. The outer frame is at (100, 540) of
 * the page and 150 px tall. The inner frame is at the top of the outer one's
 * window, 250 px tall, and holds the target at y 151..193 of its window: past
 * the outer frame's edge, though on the page (y 691..733 of 900). Scrolling
 * the outer frame's window, which is the inner frame element's, shows it.
 */
class FramedHost extends FakeHost {
  seen: [target: string, fn: unknown, arg: any][] = []
  innerPlan: ScrollPlan = { ...below, deltaY: 60, hoverX: 200, hoverY: 60 }
  hit: Record<string, string | null> = {}
  outerScrolls = true
  frames(target: string): string[] {
    return target === '#t' ? ['inner', 'outer'] : []
  }
  override offset(): [number, number] {
    return [100, 540]
  }
  override viewport(): [number, number] {
    return [1280, 900]
  }
  override evaluate<A, R>(target: string, fn: (el: any, arg: A) => R, arg?: A): R {
    this.seen.push([target, fn, arg])
    const cut = { x: 120, y: 151, width: 140, height: 42 }
    if (fn === (FRAME_VIEW_JS as unknown)) {
      // The outer frame's window is the page's; the inner frame fills the outer one's window.
      if (target === 'outer') return { box: { x: 100, y: 540, width: 400, height: 150 }, clip: { x: 100, y: 540, width: 400, height: 150 }, scrolls: this.outerScrolls } as R
      return { box: { x: 0, y: 0, width: 380, height: 250 }, clip: { x: 0, y: 0, width: 380, height: 150 }, scrolls: true } as R
    }
    if (fn === (HIT_TEST_JS as unknown)) return (this.hit[target] ?? null) as R
    if (fn === (SETTLE_JS as unknown)) return cut as R
    if (target === '#t') return { ...below, deltaY: 0, box: cut } as R
    if (target === 'inner') return { ...this.innerPlan, box: cut } as R
    return { ...below, deltaY: 30, box: cut } as R
  }
  /** The arguments of the plans run on `target`, as the page gets them. */
  plansOf(target: string) {
    return this.seen.filter(([t, fn]) => t === target && fn === (SCROLL_PLAN_JS as unknown)).map(([, , arg]) => JSON.parse(JSON.stringify(arg)))
  }
}

describe('Actions on a target in frames', () => {
  it('tells each plan what the frames around its window show of it', async () => {
    const host = new FramedHost()
    await actions(host).measure('#t')
    const views = host.seen.filter(([, fn]) => fn === (FRAME_VIEW_JS as unknown))
    expect(views.map(([t, , arg]) => [t, arg])).toEqual([
      ['outer', { x: 0, y: 0, width: 1280, height: 900 }],
      ['inner', { x: 0, y: 0, width: 400, height: 150 }],
    ])
    expect(host.plansOf('#t')[0].clip).toEqual({ x: 0, y: 0, width: 380, height: 150 })
    expect(host.plansOf('inner')[0].clip).toEqual({ x: 0, y: 0, width: 400, height: 150 })
  })

  it('tells a plan when its window is one of a frame that a wheel does not scroll', async () => {
    const host = new FramedHost()
    host.outerScrolls = false
    await actions(host).measure('#t')
    // The inner frame element is in the outer frame's window.
    expect(host.plansOf('inner')[0].still).toBe(true)
    expect(host.plansOf('#t')[0].still).toBe(false)
  })

  it('takes the scroll of the nearest window around the target that brings it into view', async () => {
    const host = new FramedHost()
    const plan = await actions(host).measure('#t')
    // The target's own window cannot scroll; the outer frame's, which holds the inner frame, can.
    expect(plan).toMatchObject({ inView: false, deltaY: 60, hoverX: 300, hoverY: 600 })
    expect(plan?.box).toEqual({ x: 220, y: 691, width: 140, height: 42 })
    // The inner frame's plan is asked about the target, where it is in that frame's window.
    expect(host.plansOf('inner')[0]).toMatchObject({
      part: { x: 120, y: 151, width: 140, height: 42 },
      page: { x: -100, y: -540, width: 1280, height: 900 },
    })
    expect(host.plansOf('outer')).toEqual([])
  })

  it('does not scroll the page for what a frame that cannot scroll cuts off', async () => {
    const host = new FramedHost()
    host.innerPlan = { ...below, deltaY: 0 }
    // The page could scroll, but no scroll of it shows what the outer frame cuts off.
    expect(await actions(host).measure('#t')).toMatchObject({ inView: false, deltaY: 0, cutOff: true })
    expect(host.plansOf('outer')).toEqual([])
  })

  it('misses a target no wheel brings into view, saying why, with no input sent', async () => {
    const host = new FramedHost()
    host.innerPlan = { ...below, deltaY: 0 }
    const error = await actions(host).click('#t', { attempts: 2 }).catch((e) => e)
    expect(error).toBeInstanceOf(Missed)
    expect(error.message).toBe(CUT_OFF)
    // Only real input reaches a target: nothing was turned, moved or pressed.
    expect(host.kinds()).toEqual([])
  })

  it('scrolls the page for a target the frames show but the page does not', async () => {
    const host = new FramedHost()
    host.innerPlan = { ...inView }
    const own = host.evaluate.bind(host)
    // Both frames show the target (y 151..193 of the inner one); the page ends at y 900, above its edge margin.
    host.evaluate = ((target: string, fn: unknown, arg: unknown) =>
      fn !== (FRAME_VIEW_JS as unknown)
        ? own(target, fn as any, arg)
        : target === 'outer'
          ? { box: { x: 100, y: 540, width: 400, height: 400 }, clip: { x: 100, y: 540, width: 400, height: 360 }, scrolls: true }
          : { box: { x: 0, y: 0, width: 380, height: 250 }, clip: { x: 0, y: 0, width: 380, height: 250 }, scrolls: true }) as typeof host.evaluate
    expect(await actions(host).measure('#t')).toMatchObject({ deltaY: 30 })
    expect(host.plansOf('outer')[0]).toMatchObject({
      part: { x: 220, y: 691, width: 140, height: 42 },
      page: { x: 0, y: 0, width: 1280, height: 900 },
    })
    expect(host.plansOf('outer')[0].clip).toBeUndefined()
  })

  /** A FramedHost whose frames are tall enough to show the target, with `views` and `plans` put over its own. */
  const shown = (views: Record<string, Partial<FrameView>> = {}, plans: Record<string, Partial<ScrollPlan>> = {}) => {
    const host = new FramedHost()
    const own = host.evaluate.bind(host)
    const tall: Record<string, FrameView> = {
      outer: { box: { x: 100, y: 540, width: 400, height: 300 }, clip: { x: 100, y: 540, width: 400, height: 300 }, scrolls: true },
      inner: { box: { x: 0, y: 0, width: 380, height: 250 }, clip: { x: 0, y: 0, width: 380, height: 250 }, scrolls: true },
    }
    host.evaluate = ((target: string, fn: unknown, arg: unknown) => {
      const got = own(target, fn as any, arg) as object
      if (fn === (FRAME_VIEW_JS as unknown)) return { ...tall[target], ...views[target] }
      return fn === (SCROLL_PLAN_JS as unknown) && plans[target] ? { ...got, ...plans[target] } : got
    }) as typeof host.evaluate
    return host
  }

  it('turns no wheel for a target in columns that a frame does not show', async () => {
    // The inner frame's window could scroll, but what is around the frame leaves it no width.
    const host = shown({ inner: { clip: { x: 0, y: 0, width: 0, height: 250 } } }, { '#t': { deltaY: 80 } })
    expect(await actions(host).measure('#t')).toMatchObject({ inView: false, deltaY: 0, cutOff: true })
    expect(host.plansOf('inner')).toEqual([])
    expect(host.plansOf('outer')).toEqual([])
    const error = await actions(host).click('#t', { attempts: 2 }).catch((e) => e)
    expect(error).toBeInstanceOf(Missed)
    expect(error.message).toBe(CUT_OFF)
    expect(host.kinds()).toEqual([])
  })

  it('does not say a frame cuts off a target that the frames show', async () => {
    // The frames show all of the target; it has no part to press for another reason (something covers it).
    const host = shown({}, { inner: { deltaY: 0 }, outer: { deltaY: 0 } })
    const plan = await actions(host).measure('#t')
    expect(plan).toMatchObject({ inView: false, deltaY: 0, region: null })
    expect(plan?.cutOff).toBeUndefined()
    const error = await actions(host).click('#t', { attempts: 2 }).catch((e) => e)
    expect(error).toBeInstanceOf(Missed)
    expect(error.message).toBe('element is outside of the viewport or covered')
  })

  it('wheels in the window around the frame, over it', async () => {
    const host = new FramedHost()
    await actions(host).intoView('#t')
    const wheel = host.calls.findIndex((c) => c[0] === 'wheel')
    expect(wheel).toBeGreaterThan(0)
    expect(host.calls.slice(0, wheel).filter((c) => c[0] === 'move').at(-1)?.slice(1, 3)).toEqual([300, 600])
  })

  it('leaves the windows around the target alone when its own window is in view or can scroll', async () => {
    const host = new FramedHost()
    const own = host.evaluate.bind(host)
    host.evaluate = ((target: string, fn: unknown, arg: unknown) =>
      target === '#t' && fn === (SCROLL_PLAN_JS as unknown) ? { ...below, deltaY: 45 } : own(target, fn as any, arg)) as typeof host.evaluate
    expect(await actions(host).measure('#t')).toMatchObject({ deltaY: 45 })
    expect(host.plansOf('inner')).toEqual([])
  })

  it('does not look past a frame that cuts the target off whole', async () => {
    const host = new FramedHost()
    const own = host.evaluate.bind(host)
    host.evaluate = ((target: string, fn: unknown, arg: unknown) =>
      target === 'inner' && fn === (FRAME_VIEW_JS as unknown)
        ? { box: { x: 0, y: 0, width: 380, height: 100 }, clip: { x: 0, y: 0, width: 380, height: 100 }, scrolls: true }
        : own(target, fn as any, arg)) as typeof host.evaluate
    expect(await actions(host).measure('#t')).toMatchObject({ inView: false, deltaY: 0 })
    expect(host.plansOf('inner')).toEqual([])
    expect(host.plansOf('outer')).toEqual([])
  })

  it('misses where a frame around the target does not take the press', async () => {
    const host = new FramedHost()
    host.evaluate = ((own) => ((target: string, fn: unknown, arg: unknown) =>
      target === '#t' && fn === (SCROLL_PLAN_JS as unknown) ? { ...inView } : own(target, fn as any, arg)) as typeof host.evaluate)(host.evaluate.bind(host))
    host.hit = { outer: '<div> intercepts pointer events' }
    await expect(actions(host).click('#t', { attempts: 1 })).rejects.toThrow(/^<div> intercepts pointer events$/)
    expect(host.kinds()).not.toContain('click')
    // Each frame is asked about the point where it is in the frame's own window, outermost first.
    const [x, y] = host.calls.filter((c) => c[0] === 'move').at(-1)!.slice(1, 3) as number[]
    const asked = host.seen.filter(([, fn]) => fn === (HIT_TEST_JS as unknown))
    // The aim looked for a point the frames take before the cursor moved; none does, so the check at the cursor misses.
    expect(asked.map(([t]) => t).every((t) => t === 'outer')).toBe(true)
    expect(asked.map(([t, , arg]) => [t, arg]).at(-1)).toEqual(['outer', { x, y, pressing: false }])
    host.hit = { inner: 'element is not at the point' }
    host.seen.length = 0
    await expect(actions(host).click('#t', { attempts: 1 })).rejects.toThrow(/element is not at the point/)
    const [x2, y2] = host.calls.filter((c) => c[0] === 'move').at(-1)!.slice(1, 3) as number[]
    expect(host.seen.filter(([, fn]) => fn === (HIT_TEST_JS as unknown)).map(([t, , arg]) => [t, arg]).slice(-2)).toEqual([
      ['outer', { x: x2, y: y2, pressing: false }],
      ['inner', { x: x2 - 100, y: y2 - 540, pressing: false }],
    ])
  })

  it('presses once every frame and the target take the point', async () => {
    const host = new FramedHost()
    host.evaluate = ((own) => ((target: string, fn: unknown, arg: unknown) =>
      target === '#t' && fn === (SCROLL_PLAN_JS as unknown) ? { ...inView } : own(target, fn as any, arg)) as typeof host.evaluate)(host.evaluate.bind(host))
    await actions(host).click('#t')
    expect(host.kinds().filter((k) => k === 'click')).toHaveLength(1)
    // At the aim, at the cursor and just before the press, each time through every frame to the target.
    expect(host.seen.filter(([, fn]) => fn === (HIT_TEST_JS as unknown)).map(([t]) => t)).toEqual(['outer', 'inner', '#t', 'outer', 'inner', '#t', 'outer', 'inner', '#t'])
  })
})

describe('Actions on a target in the page that no wheel brings into view', () => {
  it('misses it with no input sent, as a box that hides its overflow leaves it out of reach', async () => {
    const host = new FakeHost([{ ...below, deltaY: 0 }])
    const error = await actions(host).click('#t', { attempts: 2 }).catch((e) => e)
    expect(error).toBeInstanceOf(Missed)
    expect(error.message).toBe('element is outside of the viewport or covered')
    expect(host.inputs()).toEqual([])
  })
})

/**
 * A page that stalls once, as a busy browser does: from its `head`-th wheel it
 * takes no wheel for `stallMs`, then all of them at once. In between it looks
 * landed, with most of the scroll still to come.
 */
class StallingHost extends ScrollingHost {
  private frozenUntil: number | null = null
  private late = 0
  private seen = 0
  constructor(ratio: number, top: number, readonly head: number, readonly stallMs = 300, readonly max = Infinity) {
    super(ratio, top)
  }
  private thaw() {
    if (this.frozenUntil !== null && this.t >= this.frozenUntil) {
      this.scrollY += this.late
      this.late = 0
    }
    this.scrollY = Math.min(Math.max(this.scrollY, 0), this.max)
  }
  wheel(dx: number, dy: number) {
    this.thaw()
    this.seen += 1
    if (this.seen === this.head) this.frozenUntil = this.t + this.stallMs
    if (this.frozenUntil !== null && this.t < this.frozenUntil) {
      this.calls.push(['wheel', dx, dy, this.t])
      this.late += dy * this.ratio
    } else super.wheel(dx, dy)
    this.thaw()
  }
  evaluate<A, R>(target: string, fn: (el: any, arg: A) => R, arg?: A): R {
    this.thaw()
    const plan = super.evaluate(target, fn, arg) as any
    if (fn !== (SCROLL_PLAN_JS as unknown) || this.max === Infinity) return plan
    return { ...plan, room: plan.deltaY > 0 ? this.max - this.scrollY : this.scrollY } as R
  }
}

/** A page whose scroller ends at `max`, with the target still below: the plan says what room the scroller has. */
class EndingHost extends ScrollingHost {
  constructor(ratio: number, top: number, readonly max: number) {
    super(ratio, top)
  }
  wheel(dx: number, dy: number) {
    super.wheel(dx, dy)
    this.scrollY = Math.min(this.scrollY, this.max)
  }
  evaluate<A, R>(target: string, fn: (el: any, arg: A) => R, arg?: A): R {
    const plan = super.evaluate(target, fn, arg)
    return fn === (SCROLL_PLAN_JS as unknown) ? ({ ...plan, room: this.max - this.scrollY } as R) : plan
  }
}

describe('a scroll that runs into its scroller’s limit', () => {
  it('gives no reading of the wheel scale', async () => {
    for (let seed = 1; seed <= 10; seed++) {
      // 350 px to go and 100 px of room: the scroll moves 100 px whatever the wheel sent.
      const host = new EndingHost(0.94, 650, 100)
      const a = actions(host, seed)
      await a.intoView('#t')
      expect(host.scrollY).toBe(100)
      // Read from that scroll, the scale is some 3 wheel px a page px, and every later scroll is three times too long.
      expect(a.wheelScale).toBeNull()
    }
  })

  it('reads the scale from a scroll that stops short of the limit', async () => {
    const host = new EndingHost(0.94, 2200, 5000)
    const a = actions(host, 3)
    await a.intoView('#t')
    expect(a.wheelScale).toBeCloseTo(1 / 0.94, 1)
  })
})

describe('a wheel on a small screen', () => {
  it('never scrolls a screen in one event: the notches a frame merges past it go in the next frames', async () => {
    /** A short window: 300 px high. */
    class ShortHost extends FakeHost {
      override viewport(): [number, number] {
        return [1280, 300]
      }
    }
    let merged = 0
    for (let seed = 0; seed < 30; seed++) {
      const host = new ShortHost()
      const a = actions(host, seed, { settings: { scroll: { device: 'mouse' } } })
      // A page that moves 50 px a notch gets flicks of twice the notches, many of them in one frame.
      a.wheelScale = 2
      await a.wheel(0, 3400)
      const sent = host.calls.filter((c) => c[0] === 'wheel').map((c) => c[2] as number)
      expect(sent.reduce((s, d) => s + d, 0)).toBe(6800)
      // In page px, each event moves less than the 300 px screen, by at least a notch.
      for (const d of sent) expect(d / 2).toBeLessThanOrEqual(300 - 100 / 2)
      const free = new FakeHost()
      const b = actions(free, seed, { settings: { scroll: { device: 'mouse' } } })
      b.wheelScale = 2
      await b.wheel(0, 3400)
      merged += free.calls.filter((c) => c[0] === 'wheel' && (c[2] as number) / 2 > 300).length
    }
    // Without the limit, some events would scroll more than the screen.
    expect(merged).toBeGreaterThan(0)
  })
})

describe('a browser that stalls mid-scroll', () => {
  it('does not keep the scale read while part of the scroll was still to come', async () => {
    for (let seed = 1; seed <= 10; seed++) {
      // 350 px to go, and the page takes only the first two wheels before it stalls.
      const host = new StallingHost(0.94, 650, 3)
      const a = actions(host, seed)
      a.scrollPasses = 8
      await a.intoView('#t')
      const goal = host.top - 300
      // Read at the stall alone, the scale is 2 or more, and each scroll then overshoots by more than it corrects.
      expect(Math.abs(host.scrollY - goal)).toBeLessThan(60)
      expect(a.wheelScale).toBeCloseTo(1 / 0.94, 1)
    }
  })

  it('comes back from that scale in a scroller it throws from limit to limit', async () => {
    for (let seed = 1; seed <= 10; seed++) {
      // The scroller ends 250 px past the goal: with the scale read at the stall, each scroll runs into a limit.
      const host = new StallingHost(0.94, 650, 3, 300, 600)
      const a = actions(host, seed)
      a.scrollPasses = 8
      await a.intoView('#t')
      expect(Math.abs(host.scrollY - (host.top - 300))).toBeLessThan(60)
    }
  })
})
