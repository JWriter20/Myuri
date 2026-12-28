import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync } from 'node:fs'
import { chromium, type Browser, type ElementHandle, type Locator, type Page } from 'playwright-core'
import { Actions, CUT_OFF, Missed, type Button, type Host } from '../src/actions.js'
import { makeRng } from '../src/rng.js'

/**
 * A host whose targets are Playwright locators: a page function runs in the
 * window of the locator's frame, and the host says where that window is on
 * the page. A launcher that humanizes `locator.click()` is such a host.
 */

const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath())
  } catch {
    return false
  }
})()

/**
 * How an isolated world may run a page function: `window` there is the
 * world's own global, not the frame's window, though everything read from it
 * is the window's (Camoufox's page agent).
 */
const isolated = (fn: unknown) =>
  new Function(
    'el',
    'arg',
    `const window = new Proxy(globalThis, {
      get: (target, key) => {
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    return (${fn})(el, arg)`,
  )

type Target = Locator | ElementHandle

class LocatorHost implements Host<Target> {
  constructor(
    readonly page: Page,
    readonly world: (fn: unknown) => unknown = (fn) => fn,
  ) {}
  move(x: number, y: number) {
    return this.page.mouse.move(x, y)
  }
  async click(button: Button, clickCount: number) {
    await this.page.mouse.down({ button, clickCount })
    await this.page.mouse.up({ button, clickCount })
  }
  down(button: Button) {
    return this.page.mouse.down({ button })
  }
  up(button: Button) {
    return this.page.mouse.up({ button })
  }
  wheel(dx: number, dy: number) {
    return this.page.mouse.wheel(dx, dy)
  }
  keyDown(key: string) {
    return this.page.keyboard.down(key)
  }
  keyUp(key: string) {
    return this.page.keyboard.up(key)
  }
  insertText(text: string) {
    return this.page.keyboard.insertText(text)
  }
  evaluate<A, R>(target: Target, fn: (el: any, arg: A) => R, arg: A) {
    return (target as Locator).evaluate(this.world(fn) as (el: any, arg: A) => R, arg)
  }
  /** The frame element of each frame from the target's up to the page. */
  async frames(target: Target): Promise<ElementHandle[]> {
    const frames: ElementHandle[] = []
    const handle = await (target as Locator).elementHandle()
    for (let frame = await handle?.ownerFrame(); frame?.parentFrame(); frame = frame.parentFrame()) frames.push(await frame.frameElement())
    return frames
  }
  async offset(target: Target): Promise<[number, number] | null> {
    const box = await target.boundingBox()
    if (!box) return null
    const [x, y] = await target.evaluate((el) => {
      const r = el.getBoundingClientRect()
      return [r.x, r.y]
    })
    return [box.x - x, box.y - y]
  }
  async viewport(): Promise<[number, number]> {
    return await this.page.evaluate(() => [innerWidth, innerHeight])
  }
  now() {
    return performance.now()
  }
  sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;')

/** A frame at (`left`, `top`) of the page holding a button; the frame records each press it gets as [x, y, target]. */
const framed = (frame: string, button: string) => `<!doctype html><html><body style="margin:0">
  <iframe name="f" style="position:absolute;${frame};border:0" srcdoc="${esc(`<!doctype html><html><body style="margin:0">
    <button id="target" style="position:absolute;${button};padding:0;border:0"></button>
    <script>
      window.presses = []
      addEventListener('mousedown', (e) => presses.push([e.clientX, e.clientY, e.target.id || e.target.tagName]), true)
    </script>
  </body></html>`)}"></iframe>
</body></html>`

const RECORD = `<script>
  window.presses = []
  addEventListener('mousedown', (e) => presses.push(e.target.id || e.target.tagName), true)
</script>`

/**
 * A page whose frame `f`, at (100, 300) and 150 px tall, holds frame `g`, 250 px
 * tall, with a button at y 151..193 of it: past the edge of `f`, but on the
 * page (y 451..493 of 600). Each document records what its presses land on.
 * The page is tall, so a wheel that no frame takes scrolls it. `outer` styles
 * the document of `f`, `frame` and `inner` are attributes of `f` and `g`, `wrap`
 * styles a box around `g`, `held` styles `g` itself, and `cover` goes in the page.
 */
const nested = ({ outer = '', frame = '', inner = '', wrap = '', top = 151, cover = '', held = '' } = {}) => `<!doctype html><html><body id="page" style="margin:0;height:3000px">${RECORD}
  <iframe name="f" ${frame} style="position:absolute;left:100px;top:300px;width:400px;height:150px;border:0" srcdoc="${esc(`<!doctype html><html style="${outer}"><body style="margin:0">${RECORD}
    <div style="${wrap}"><iframe name="g" ${inner} style="display:block;width:380px;height:250px;border:0;${held}" srcdoc="${esc(`<!doctype html><html><body style="margin:0">${RECORD}
      <button id="target" style="position:absolute;left:120px;top:${top}px;width:140px;height:42px;padding:0;border:0"></button>
    </body></html>`)}"></iframe></div>
  </body></html>`)}"></iframe>
  ${cover}
</body></html>`

describe.skipIf(!hasChromium)('a host of locators in frames (live browser)', () => {
  let browser: Browser

  beforeAll(async () => {
    browser = await chromium.launch()
  })
  afterAll(async () => {
    await browser?.close()
  })

  /** Click the frame's button through a locator host; the presses the frame got. */
  async function pressesOf(html: string, world?: (fn: unknown) => unknown): Promise<[number, number, string][]> {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
    try {
      await page.setContent(html)
      const target = page.frameLocator('iframe[name=f]').locator('#target')
      await target.waitFor()
      const actions = new Actions(new LocatorHost(page, world), makeRng(7), { os: 'windows' })
      await actions.click(target, { attempts: 1 })
      return await page.frames()[1].evaluate(() => (window as any).presses)
    } finally {
      await page.close()
    }
  }

  // The frame is at (200, 150) and the 12x22 button at (90, 10) in it.
  const offsetFrame = framed('left:200px;top:150px;width:400px;height:200px', 'left:90px;top:10px;width:12px;height:22px')

  for (const [name, world] of [['the frame’s own world', undefined], ['an isolated world', isolated]] as const) {
    it(`presses a button in an offset frame where it is, from ${name}`, async () => {
      const presses = await pressesOf(offsetFrame, world)
      expect(presses).toHaveLength(1)
      const [x, y, on] = presses[0]
      expect(on).toBe('target')
      expect(x).toBeGreaterThanOrEqual(90)
      expect(x).toBeLessThanOrEqual(102)
      expect(y).toBeGreaterThanOrEqual(10)
      expect(y).toBeLessThanOrEqual(32)
    })
  }

  /** Click the button of `nested` through a locator host; what each document's presses landed on, and how far `f` scrolled. */
  async function nestedPresses(html: string, world?: (fn: unknown) => unknown) {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
    try {
      await page.setContent(html)
      const target = page.frameLocator('iframe[name=f]').frameLocator('iframe[name=g]').locator('#target')
      await target.waitFor()
      const actions = new Actions(new LocatorHost(page, world), makeRng(7), { os: 'windows' })
      const error = await actions.click(target, { attempts: 1 }).then(
        () => null,
        (e) => e,
      )
      const [top, f, g] = page.frames()
      const presses = (frame: typeof top) => frame.evaluate(() => (window as any).presses as string[])
      return {
        error,
        page: await presses(top),
        f: await presses(f),
        g: await presses(g),
        scrolled: await f.evaluate(() => scrollY),
        pageScrolled: await top.evaluate(() => scrollY),
      }
    } finally {
      await page.close()
    }
  }

  // An opaque origin: no frame can read another, as with a frame from another site.
  for (const [name, inner] of [['a same-origin frame', ''], ['a cross-origin frame', 'sandbox="allow-scripts"']] as const) {
    it(`scrolls the frame around ${name} to a button it cuts off, and presses the button`, async () => {
      const got = await nestedPresses(nested({ inner }))
      expect(got.error).toBeNull()
      expect(got).toMatchObject({ page: [], f: [], g: ['target'], pageScrolled: 0 })
      expect(got.scrolled).toBeGreaterThan(43)
    })

    for (const [how, fixed] of [
      ['whose document hides its overflow', { outer: 'overflow:hidden' }],
      ['that says scrolling="no"', { frame: 'scrolling="no"' }],
    ] as const) {
      it(`misses a button that the frame around ${name} cuts off, ${how}, and scrolls nothing`, async () => {
        const got = await nestedPresses(nested({ inner, ...fixed }))
        expect(got.error).toBeInstanceOf(Missed)
        expect(got.error.message).toBe(CUT_OFF)
        // A person has no wheel that shows it, so nothing is pressed and nothing scrolled, by wheel or script.
        expect(got).toMatchObject({ page: [], f: [], g: [], scrolled: 0, pageScrolled: 0 })
      })
    }

    it(`misses a button in ${name} that a box clipping its overflow cuts off, and scrolls nothing`, async () => {
      const got = await nestedPresses(nested({ inner, wrap: 'height:150px;overflow:clip' }))
      expect(got.error).toBeInstanceOf(Missed)
      expect(got.error.message).toBe(CUT_OFF)
      expect(got).toMatchObject({ page: [], f: [], g: [], scrolled: 0, pageScrolled: 0 })
    })

    it(`misses a button in ${name} that the page covers`, async () => {
      const cover = '<div id="cover" style="position:absolute;left:100px;top:300px;width:400px;height:150px"></div>'
      const got = await nestedPresses(nested({ inner, top: 20, cover }))
      expect(got.error).toBeInstanceOf(Missed)
      expect(got.error.message).toBe('<div> intercepts pointer events')
      expect(got).toMatchObject({ page: [], f: [], g: [] })
    })
  }

  it('scrolls to a button below a box that clips its overflow sideways only', async () => {
    // `overflow-x: clip` leaves what is below the 150 px box showing, so the frame's scroll shows the button.
    const got = await nestedPresses(nested({ wrap: 'height:150px;overflow-x:clip' }))
    expect(got.error).toBeNull()
    expect(got).toMatchObject({ page: [], f: [], g: ['target'], pageScrolled: 0 })
    expect(got.scrolled).toBeGreaterThan(43)
  })

  // A fixed frame is held by the viewport, and no box around it clips it, but for a box that holds fixed boxes.
  it('presses a button in a fixed frame below a box that hides its overflow', async () => {
    const got = await nestedPresses(nested({ top: 105, held: 'position:fixed;left:0;top:0', wrap: 'height:100px;overflow:hidden' }))
    expect(got).toMatchObject({ error: null, page: [], f: [], g: ['target'], scrolled: 0, pageScrolled: 0 })
  })

  for (const [how, holds] of [
    ['a transform', 'transform:translateX(0)'],
    ['a filter', 'filter:opacity(1)'],
    ['paint containment', 'contain:paint'],
  ] as const) {
    it(`misses a button in a fixed frame that a box with ${how} cuts off, after one try of the wheel over the box`, async () => {
      const got = await nestedPresses(nested({ top: 105, held: 'position:fixed;left:0;top:0', wrap: `height:100px;overflow:hidden;${holds}` }))
      expect(got.error).toBeInstanceOf(Missed)
      expect(got.error.message).toBe(CUT_OFF)
      // A box that hides its overflow may scroll by the page's own wheel handler, so a person turns the wheel over it
      // once. It has none: the wheel goes on to the page, and nothing is pressed.
      expect(got).toMatchObject({ page: [], f: [], g: [], scrolled: 0 })
      expect(got.pageScrolled).toBeGreaterThan(0)
    })
  }

  it('misses a button in a frame that a box leaves no width, and scrolls nothing', async () => {
    // The frame around could scroll down to the button's rows, but no wheel shows its columns.
    const got = await nestedPresses(nested({ wrap: 'width:0;overflow:hidden' }))
    expect(got.error).toBeInstanceOf(Missed)
    expect(got.error.message).toBe(CUT_OFF)
    expect(got).toMatchObject({ page: [], f: [], g: [], scrolled: 0, pageScrolled: 0 })
  })

  it('scrolls the frame around a button from an isolated world', async () => {
    const got = await nestedPresses(nested(), isolated)
    expect(got).toMatchObject({ error: null, page: [], f: [], g: ['target'] })
  })

  it('misses a button in the page that a box hiding its overflow cuts off, after one try of the wheel over the box', async () => {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
    try {
      await page.setContent(`<!doctype html><html><body style="margin:0;height:3000px">${RECORD}
        <div id="box" style="position:absolute;left:100px;top:100px;width:300px;height:150px;overflow:hidden">
          <div style="height:160px"></div><button id="target" style="width:140px;height:42px;padding:0;border:0"></button>
        </div></body></html>`)
      const actions = new Actions(new LocatorHost(page), makeRng(7), { os: 'windows' })
      const error = await actions.click(page.locator('#target'), { attempts: 1 }).catch((e) => e)
      expect(error).toBeInstanceOf(Missed)
      // The box has no wheel handler: the one try of the wheel over it goes on to the page, and nothing is pressed.
      const [presses, boxScrolled, pageScrolled] = await page.evaluate(() => [(window as any).presses, document.querySelector('#box')!.scrollTop, scrollY])
      expect([presses, boxScrolled]).toEqual([[], 0])
      expect(pageScrolled).toBeGreaterThan(0)
    } finally {
      await page.close()
    }
  })

  /**
   * Click the button of the 300x200 frame F in `body`, at (200, 150) of it and 80x40, through a locator host: whether F
   * is of the page's origin or not (an opaque one). The error, and how often the button and anything at all was pressed.
   */
  async function clickIn(body: string, sandbox: string) {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
    try {
      await page.setContent(`<!doctype html><html><body style="margin:0">${RECORD}${body.replaceAll('FRAME', `iframe ${sandbox} srcdoc="${esc(`<!doctype html><html><body style="margin:0">${RECORD}
        <button id="target" style="position:absolute;left:200px;top:150px;width:80px;height:40px"></button></body></html>`)}"`)}</body></html>`)
      const [top, frame] = page.frames()
      // From the frame itself: no selector goes into a closed shadow root.
      const target = frame.locator('#target')
      await target.waitFor()
      const error = await new Actions(new LocatorHost(page), makeRng(7), { os: 'windows' }).click(target, { attempts: 1 }).then(
        () => null,
        (e) => e,
      )
      const presses = [...(await top.evaluate(() => (window as any).presses)), ...(await frame.evaluate(() => (window as any).presses))]
      return { error, presses }
    } finally {
      await page.close()
    }
  }

  const F = '<FRAME style="width:300px;height:200px;border:0"></iframe>'
  const HELD = '<FRAME style="width:300px;height:200px;border:0;position:absolute"></iframe>'
  const SCALED = 'transform:scale(1.5);transform-origin:0 0'
  const SMALL = 'width:100px;height:60px;overflow:hidden'
  const COVER = '<div style="position:absolute;left:0;top:0;width:500px;height:400px"></div>'
  const root = (mode: string, html: string) => `<div><template shadowrootmode="${mode}">${html}</template></div>`

  for (const [origin, sandbox] of [['same-origin', ''], ['cross-origin', 'sandbox="allow-scripts"']] as const) {
    // Mirrored in python/tests/test_whole_frames.py.
    for (const [where, body] of [
      ['in a closed shadow root', root('closed', F)],
      ['in an open shadow root in a closed one', root('closed', root('open', F))],
      ['in a closed shadow root in a closed one', root('closed', root('closed', F))],
      ['that is scaled', `<FRAME style="width:300px;height:200px;border:10px solid;padding:10px;${SCALED}"></iframe>`],
      ['in a scaled box that hides its overflow', `<div style="width:300px;height:200px;overflow:hidden;${SCALED}">${F}</div>`],
      ['in an inline box, which clips nothing', `<span style="overflow:hidden">${F}</span>`],
      ['in an element with no box, which clips nothing', `<div style="display:contents;overflow:hidden">${F}</div>`],
      ['in a foreignObject', `<svg width="400" height="300"><foreignObject width="400" height="300">${F}</foreignObject></svg>`],
      ['within the clip margin of a box', `<div style="width:300px;height:60px;overflow:clip;overflow-clip-margin:300px">${F}</div>`],
      ['in a popover of a small box', `<div style="${SMALL};transform:translate(0)"><div id="pop" popover="manual">${F}</div></div><script>pop.showPopover()</script>`],
      ['in a modal dialog of a small box', `<div style="${SMALL};transform:translate(0)"><dialog id="modal">${F}</dialog></div><script>modal.showModal()</script>`],
      ['positioned out of a small box, by way of an inline box with a transform', `<div style="${SMALL}"><span style="transform:translate(0)">${HELD}</span></div>`],
      ['positioned out of a small box, by way of a size container', `<div style="${SMALL}"><div style="container-type:inline-size">${HELD}</div></div>`],
      ['positioned out of a small box, by way of a table row with containment', `<div style="${SMALL}"><table><tr style="contain:paint"><td>${HELD}</td></tr></table></div>`],
      ['within the clip margin of a box, from its border', `<div style="width:300px;height:60px;border:60px solid;overflow:clip;overflow-clip-margin:border-box 80px">${F}</div>`],
    ]) {
      it(`presses a button in a ${origin} frame ${where}`, async () => {
        expect(await clickIn(body, sandbox)).toEqual({ error: null, presses: ['target'] })
      })
    }

    for (const [where, body, why] of [
      ['that an element over its closed shadow root covers', root('closed', F) + COVER, '<div> intercepts pointer events'],
      ['that an element in its closed shadow root covers', root('closed', F + COVER), '<div> intercepts pointer events'],
      ['that an element in the closed root around its own covers', root('closed', root('closed', F) + COVER), '<div> intercepts pointer events'],
      ['that a scaled box cuts off', `<div style="width:300px;height:120px;overflow:clip;${SCALED}">${F}</div>`, CUT_OFF],
      ['that is scaled past the edge of a box', `<div style="width:290px;height:300px;overflow:clip"><FRAME style="width:300px;height:200px;border:0;${SCALED}"></iframe></div>`, CUT_OFF],
      ['that a box cuts off past its clip margin', `<div style="width:300px;height:60px;overflow:clip;overflow-clip-margin:20px">${F}</div>`, CUT_OFF],
      ['that a box cuts off past its clip margin, from its content', `<div style="width:300px;height:60px;padding:90px 0;overflow:clip;overflow-clip-margin:content-box 80px">${F}</div>`, CUT_OFF],
      ['that a box in a popover cuts off', `<div id="pop" popover="manual"><div style="width:300px;height:120px;overflow:clip">${F}</div></div><script>pop.showPopover()</script>`, CUT_OFF],
    ]) {
      it(`misses a button in a ${origin} frame ${where}`, async () => {
        const { error, presses } = await clickIn(body, sandbox)
        expect(error).toBeInstanceOf(Missed)
        expect(error.message).toBe(why)
        expect(presses).toEqual([])
      })
    }
  }

  it('presses a button that fills a frame shorter than the page’s edge margins', async () => {
    const presses = await pressesOf(framed('left:200px;top:150px;width:300px;height:40px', 'left:0;top:0;width:40px;height:40px'))
    expect(presses.map((p) => p[2])).toEqual(['target'])
  })
})
