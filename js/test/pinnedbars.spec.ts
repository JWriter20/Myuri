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

// Two pinned bars at the top of the page (0..87 and 87..148) and a position:fixed popup host drawn above them, whose
// shadow root holds a header at `top` px: Darwinbox's calendar, opened upward. Mirrored in python/tests/test_pinned_bars.py.
const popupHtml = (top: number) => `<!doctype html><html><body style="margin:0;height:3000px">
<div style="position:fixed;top:0;left:0;right:0;height:87px;background:#ccd;z-index:10">app bar</div>
<div style="position:sticky;top:87px;height:61px;background:#dde;z-index:10;margin-top:87px">tabs</div>
<div id="host" style="position:fixed;left:36px;top:${top - 8}px;width:284px;height:354px;background:#fff;border:1px solid #888;z-index:1000"></div>
<script>
  document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<header style="margin:8px 46px;height:40px;line-height:40px"><div id="switch" style="width:192px" onclick="document.title=\\'clicked\\'">December 2008</div></header>';
  scrollTo(0, 424);
</script></body></html>`

describe.skipIf(!hasChromium)('a target and the pinned bars at the top of the page', () => {
  let browser: Browser
  beforeAll(async () => { browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH }) })
  afterAll(async () => { await browser?.close() })

  for (const top of [114, 140, 160, 274]) {
    it(`clicks the header of a fixed popup drawn over the bars, at y=${top}`, async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      await page.setContent(popupHtml(top))
      const cursor = createCursor({ driver: fromPlaywright(page), seed: 1, start: { x: 640, y: 400 } })
      await cursor.click('#host >> #switch', { attempts: 1 })
      expect(await page.title()).toBe('clicked')
      // Nothing can scroll a fixed popup: the page stays where it was.
      expect(await page.evaluate(() => scrollY)).toBe(424)
      await page.close()
    })
  }

  it('clicks a label inside a button of a fixed popup drawn over the bars, where a press lands on the button', async () => {
    // The label takes no pointer events, so a press on it lands on its button, which the hit test takes as the label.
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent(popupHtml(114).replace(
      '<div id="switch" style="width:192px" onclick="document.title=\\\'clicked\\\'">December 2008</div>',
      '<button style="width:192px;height:40px;padding:0;border:0" onclick="document.title=\\\'clicked\\\'"><span id="switch" style="pointer-events:none">December 2008</span></button>',
    ))
    expect(await page.evaluate(() => document.getElementById('host')!.shadowRoot!.querySelector('button') != null)).toBe(true)
    const cursor = createCursor({ driver: fromPlaywright(page), seed: 1, start: { x: 640, y: 400 } })
    await cursor.click('#host >> #switch', { attempts: 1 })
    expect(await page.title()).toBe('clicked')
    await page.close()
  })

  it('scrolls a target in the page out from under a sticky bar before clicking it', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent(`<!doctype html><html><body style="margin:0;height:3000px">
      <div style="position:sticky;top:0;height:148px;background:#dde;z-index:10">tabs</div>
      <button id="b" style="position:absolute;top:1000px;left:100px;width:200px;height:40px" onclick="document.title='clicked'">b</button>
      <script>scrollTo(0, 1000 - 60)</script></body></html>`)
    const cursor = createCursor({ driver: fromPlaywright(page), seed: 1, start: { x: 640, y: 400 } })
    await cursor.click('#b', { attempts: 1 })
    expect(await page.title()).toBe('clicked')
    const top = await page.evaluate(() => document.getElementById('b')!.getBoundingClientRect().top)
    expect(top).toBeGreaterThanOrEqual(148)
    await page.close()
  })
})
