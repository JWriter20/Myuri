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

// The page scrolls in a box the viewport's height, with a select 1000px down and the body hiding its overflow. With
// `slotted` the box is in a shadow root and the form is slotted into it (UKG's ukg-layout-container): the scroller is
// on the select's way up as drawn (its slot), not on its way up by parents. Without, the box is the form's parent.
// Mirrored in python/tests/test_slotted_scroller.py.
const pageHtml = (slotted: boolean) => `<!doctype html><html><body style="margin:0;height:100vh;overflow:hidden">
<div id="shell" style="display:block;height:100vh"></div>
<script>
  const shell = document.getElementById('shell');
  const form = '<div style="height:1000px">top</div><select id="far" onmousedown="document.title=\\'pressed\\'"><option>a</option><option>b</option></select><div style="height:1500px"></div>';
  if (${slotted}) {
    shell.attachShadow({ mode: 'open' }).innerHTML = '<div id="scroller" style="height:100vh;overflow-y:auto"><slot></slot></div>';
    shell.innerHTML = form;
  } else {
    shell.innerHTML = '<div id="scroller" style="height:100vh;overflow-y:auto">' + form + '</div>';
  }
</script></body></html>`

const scrollerTop = () => (document.getElementById('shell')!.shadowRoot ?? document).getElementById('scroller')!.scrollTop

describe.skipIf(!hasChromium)('a field below the fold of a scroller', () => {
  let browser: Browser
  beforeAll(async () => { browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH }) })
  afterAll(async () => { await browser?.close() })

  for (const slotted of [false, true]) {
    for (const height of [600, 800, 1000]) {
      it(`presses it in a scroller ${slotted ? 'its content is slotted into' : 'around it'}, at a ${height}px viewport`, async () => {
        const page = await browser.newPage({ viewport: { width: 1280, height } })
        await page.setContent(pageHtml(slotted))
        const cursor = createCursor({ driver: fromPlaywright(page), seed: 1, start: { x: 640, y: height / 2 } })
        await cursor.click('#far', { attempts: 1 })
        expect(await page.title()).toBe('pressed')
        // The scroller moved the field into view; the page, which hides its overflow, did not move.
        expect(await page.evaluate(scrollerTop)).toBeGreaterThan(0)
        expect(await page.evaluate(() => scrollY)).toBe(0)
        await page.close()
      })
    }
  }
})
