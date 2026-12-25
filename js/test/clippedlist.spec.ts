import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync } from 'node:fs'
import { chromium, type Browser } from 'playwright-core'
import { createCursor } from '../src/index.js'
import { fromPlaywright } from '../src/drivers/index.js'

const hasChromium = (() => {
  try {
    return existsSync(process.env.CHROMIUM_PATH ?? chromium.executablePath())
  } catch {
    return false
  }
})()

// An open list hanging past the bottom of the viewport, its 24th row the target (Oracle's State list).
const PAGE_HTML = `<!doctype html>
<html><head><style>
  * { margin: 0; box-sizing: border-box; }
  body { height: 3000px; }
  .list { position: absolute; top: 585px; left: 100px; width: 200px; height: 340px; overflow-y: auto; }
  .list div { height: 34px; }
</style></head><body>
  <button id="warm" style="position:absolute;top:1200px;left:400px">warm</button>
  <div class="list">${Array.from({ length: 60 }, (_, i) => `<div id="o${i}">${i}</div>`).join('')}</div>
</body></html>`

describe.skipIf(!hasChromium)('a row of a list cut by the viewport edge', () => {
  let browser: Browser
  beforeAll(async () => { browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH }) })
  afterAll(async () => { await browser?.close() })

  it('brings the list into view and scrolls the list to it', async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
    await page.setContent(PAGE_HTML)
    const cursor = createCursor({ driver: fromPlaywright(page), seed: 7, start: { x: 400, y: 300 } })
    // A first scroll learns the wheel's scale, so the next is sent whole, as on a long form.
    await cursor.click('#warm')
    await page.evaluate(() => ((document.querySelector('.list') as HTMLElement).style.top = `${scrollY + 585}px`))
    await page.evaluate(() => document.querySelector('#o23')!.addEventListener('click', () => ((window as any).hit = true)))
    await cursor.click('#o23', { attempts: 1 })
    expect(await page.evaluate(() => (window as any).hit)).toBe(true)
    // The page moved only far enough to show the list; the list scrolled to the row.
    expect(await page.evaluate(() => document.querySelector('.list')!.scrollTop)).toBeGreaterThan(0)
    await page.close()
  })
})
