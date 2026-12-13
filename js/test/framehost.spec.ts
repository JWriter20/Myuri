import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync } from 'node:fs'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { Actions, type Button, type Host } from '../src/actions.js'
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

class LocatorHost implements Host<Locator> {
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
  evaluate<A, R>(target: Locator, fn: (el: any, arg: A) => R, arg: A) {
    return target.evaluate(this.world(fn) as (el: any, arg: A) => R, arg)
  }
  async offset(target: Locator): Promise<[number, number] | null> {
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

  it('presses a button that fills a frame shorter than the page’s edge margins', async () => {
    const presses = await pressesOf(framed('left:200px;top:150px;width:300px;height:40px', 'left:0;top:0;width:40px;height:40px'))
    expect(presses.map((p) => p[2])).toEqual(['target'])
  })
})
