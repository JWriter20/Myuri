import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync } from 'node:fs'
import { chromium, type Browser, type Page } from 'playwright-core'
import { createCursor, type Driver } from '../src/index.js'
import { SCROLL_EDGE, SCROLL_PAD, SCROLL_PLAN_JS, type ScrollPlan, type ScrollPlanArgs } from '../src/scroll-plan.js'
import { fromPlaywright } from '../src/drivers/index.js'

const hasChromium = (() => {
  try {
    return existsSync(process.env.CHROMIUM_PATH ?? chromium.executablePath())
  } catch {
    return false
  }
})()

// A 300px list of 50 rows of 37px that opened with only `shown` px of it above the viewport's bottom edge
// (applicantpro's State / Province menu). Mirrored in python/tests/test_thin_list.py.
const pageHtml = (top: number) => `<!doctype html><html><body style="margin:0;height:3000px">
<div id="menu" style="position:absolute;left:400px;top:${top}px;width:200px;height:300px;overflow-y:auto;background:#eee">
${Array.from({ length: 50 }, (_, i) => `<div id="r${i + 1}" style="height:37px;line-height:37px" onclick="document.title='clicked ${i + 1}'">Row ${i + 1}</div>`).join('')}
</div></body></html>`

// Camoucat turns each wheel event into whole notches, 132 px each: a scroll is placed only to within a notch.
const NOTCH = 132
type Wheel = { overList: boolean; listShows: number }
const notched = (page: Page, wheels: Wheel[]): Driver => {
  const driver = fromPlaywright(page)
  return {
    ...driver,
    wheel: async (dx: number, dy: number) => {
      wheels.push(await page.evaluate(() => {
        const r = document.getElementById('menu')!.getBoundingClientRect()
        return { overList: document.getElementById('menu')!.matches(':hover'), listShows: Math.min(r.bottom, innerHeight) - Math.max(r.top, 0) }
      }))
      await driver.wheel(dx, dy && Math.sign(dy) * Math.max(1, Math.round(Math.abs(dy) / 100)) * NOTCH)
    },
  }
}

describe.skipIf(!hasChromium)('a row of a list showing a thin strip above the viewport edge', () => {
  let browser: Browser
  beforeAll(async () => { browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH }) })
  afterAll(async () => { await browser?.close() })

  for (const shown of [20, 40, 60, 80, 300]) {
    it(`scrolls the list into view, then wheels it to row 23 and clicks it, with ${shown}px of the list showing`, async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      await page.setContent(pageHtml(800 - shown))
      const wheels: Wheel[] = []
      const cursor = createCursor({ driver: notched(page, wheels), seed: 1, os: 'linux', settings: { scroll: { device: 'mouse' } }, start: { x: 640, y: 400 } })
      await cursor.click('#r23', { attempts: 1 })
      expect(await page.title()).toBe('clicked 23')
      // The list is wheeled only where it shows a row and a notch of itself, or all of itself.
      const listWheels = wheels.filter((w) => w.overList)
      expect(listWheels.length).toBeGreaterThan(0)
      for (const w of listWheels) expect(w.listShows).toBeGreaterThanOrEqual(Math.min(37 + 100, 300) - 20)
      await page.close()
    })
  }

  it('leaves a row already in view as it is: no wheel, the same click', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent(pageHtml(100))
    const wheels: Wheel[] = []
    const cursor = createCursor({ driver: notched(page, wheels), seed: 1, os: 'linux', settings: { scroll: { device: 'mouse' } }, start: { x: 640, y: 400 } })
    await cursor.click('#r5', { attempts: 1 })
    expect(await page.title()).toBe('clicked 5')
    expect(wheels).toEqual([])
    expect(await page.evaluate(() => [scrollY, document.getElementById('menu')!.scrollTop])).toEqual([0, 0])
    await page.close()
  })

  const plan = async (page: Page, selector: string, extra: Partial<ScrollPlanArgs> = {}): Promise<ScrollPlan> => {
    const handle = await page.$(selector)
    const args: ScrollPlanArgs = { finishPosition: 0.5, pad: SCROLL_PAD, edge: SCROLL_EDGE, fromX: 640, fromY: 400, ...extra }
    return (await handle!.evaluate(SCROLL_PLAN_JS as unknown as (el: Element, a: ScrollPlanArgs) => ScrollPlan, args))!
  }

  it('without a wheel step, wheels the list where it shows, as before', async () => {
    // 50px of the list shows; its 200px row is below that.
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent(`<!doctype html><body style="margin:0;height:3000px">
      <div id="list" style="position:absolute;top:730px;left:400px;width:200px;height:300px;overflow-y:auto">
        <div style="height:100px"></div><div id="tall" style="height:200px">tall</div><div style="height:400px"></div>
      </div></body>`)
    const p = await plan(page, '#tall')
    expect(p.isPage).toBe(false)
    expect(p.deltaY).toBeGreaterThan(0)
    // With the step, the page shows more of the list first.
    expect((await plan(page, '#tall', { step: 100 })).isPage).toBe(true)
    await page.close()
  })

  it('tells the page from a list that hides its overflow once the list no longer cuts the target off', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent(`<!doctype html><body style="margin:0;height:3000px">
      <div id="list" style="position:absolute;top:650px;left:400px;width:200px;height:200px;overflow:hidden">
        <div style="height:500px"></div><div id="row" style="height:37px">row</div><div style="height:500px"></div>
      </div></body>`)
    // The list cuts the row off: the list is the scroller.
    const list = await plan(page, '#row')
    expect(list.isPage).toBe(false)
    expect(list.wheelOnly).toBe(true)
    // Its handler scrolled the row inside it, below the viewport's clear band: now only the page can move it.
    await page.evaluate(() => (document.getElementById('list')!.scrollTop = 360))
    const pageStep = await plan(page, '#row')
    expect(pageStep.isPage).toBe(true)
    expect(pageStep.scroller).toBe('page')
    expect(list.scroller).not.toBe(pageStep.scroller)
    await page.close()
  })
})
