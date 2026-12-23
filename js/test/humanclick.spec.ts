import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync } from 'node:fs'
import { chromium, type Browser, type Page } from 'playwright-core'
import { createCursor } from '../src/index.js'
import { fromPlaywright } from '../src/drivers/index.js'
import { SETTLE_JS } from '../src/page-functions.js'
import { SETTLE_FRAMES } from '../src/actions.js'

const hasChromium = (() => {
  try {
    return existsSync(process.env.CHROMIUM_PATH ?? chromium.executablePath())
  } catch {
    return false
  }
})()

// Ten 30 px rows in a 120 px list that hides its overflow (Beisen's virtual list); a field below lies where the clipped rows would be.
const hiddenList = (handler: boolean) => `<!doctype html><html><body style="margin:0">
  <div id="list" style="position:absolute;top:100px;left:100px;width:200px;height:120px;overflow-y:hidden">
    ${Array.from({ length: 10 }, (_, i) => `<div id="o${i + 1}" style="height:30px" onclick="document.body.dataset.picked=this.id">Option ${i + 1}</div>`).join('')}
  </div>
  <input id="below" style="position:absolute;top:230px;left:100px;width:200px;height:200px">
  ${handler ? `<script>list.addEventListener('wheel', e => { e.preventDefault(); list.scrollTop += e.deltaY }, { passive: false })</script>` : ''}
</body></html>`

describe.skipIf(!hasChromium)('a human click in a browser', () => {
  let browser: Browser
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  })
  afterAll(async () => {
    await browser?.close()
  })
  const open = async (html: string): Promise<Page> => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
    await page.setContent(html)
    return page
  }

  it('wheels a list that hides its overflow until its 10th row shows, then clicks the row', async () => {
    const page = await open(hiddenList(true))
    const cursor = createCursor({ driver: fromPlaywright(page), seed: 3, start: { x: 500, y: 400 } })
    await cursor.click('#o10', { maxTries: 1 })
    expect(await page.evaluate(() => document.body.dataset.picked)).toBe('o10')
    expect(await page.evaluate(() => document.getElementById('list')!.scrollTop)).toBeGreaterThan(0)
    // The wheel went to the list, under the pointer, not the field below it.
    expect(await page.evaluate(() => document.activeElement?.id)).not.toBe('below')
    await page.close()
  })

  it('does not press what lies under the rows of a list that hides its overflow and has no wheel handler', async () => {
    const page = await open(hiddenList(false))
    const cursor = createCursor({ driver: fromPlaywright(page), seed: 3, start: { x: 500, y: 400 } })
    // One try of the wheel moves nothing; the row's point then lies on the field, which a press there would reach instead.
    await expect(cursor.click('#o10', { maxTries: 2 })).rejects.toThrow(/^<input> intercepts pointer events$/)
    expect(await page.evaluate(() => document.getElementById('list')!.scrollTop)).toBe(0)
    expect(await page.evaluate(() => document.body.dataset.picked)).toBeUndefined()
    expect(await page.evaluate(() => document.activeElement?.id)).not.toBe('below')
    await page.close()
  })

  it('presses a target that moved off the pointer between the aim and the press where it went', async () => {
    // 200 ms after the pointer comes to rest on the button, the page moves it down (a dialog still scrolling).
    const page = await open(`<!doctype html><html><body style="margin:0">
      <button id="t" style="position:absolute;top:300px;left:300px;width:160px;height:40px">Go</button>
      <script>
        const downs = []; let timer = null, moved = false
        document.addEventListener('mousedown', e => downs.push(e.target.id || e.target.localName))
        t.addEventListener('click', () => document.body.dataset.clicked = '1')
        t.addEventListener('mousemove', () => {
          if (moved) return
          clearTimeout(timer)
          timer = setTimeout(() => { moved = true; t.style.top = '420px' }, 200)
        })
        window.downs = downs
      </script>
    </body></html>`)
    // Seed 9's hand rests 547 ms on the button before pressing, so the button leaves while it rests, long after the check at the cursor.
    const cursor = createCursor({ driver: fromPlaywright(page), seed: 9, start: { x: 600, y: 500 } })
    await cursor.click('#t')
    expect(await page.evaluate(() => document.body.dataset.clicked)).toBe('1')
    // No press went where the button had been.
    expect(await page.evaluate(() => (window as any).downs)).toEqual(['t'])
    expect(await page.evaluate(() => document.getElementById('t')!.style.top)).toBe('420px')
    await page.close()
  })

  it('waits for a scroll to land by the page frames: until the element stays still, however long it moves', async () => {
    const page = await open(`<!doctype html><html><body style="margin:0;height:4000px">
      <div id="t" style="position:absolute;top:100px;left:100px;width:50px;height:50px"></div>
      <script>
        // Moves the box 3 px a frame for 40 frames, then stops; window.stoppedAt is the frame it stopped on.
        window.frame = 0
        const tick = () => { frame++; if (frame <= 40) { t.style.top = (100 + 3 * frame) + 'px'; if (frame === 40) window.stoppedAt = frame } requestAnimationFrame(tick) }
        requestAnimationFrame(tick)
      </script>
    </body></html>`)
    const el = await page.$('#t')
    const box = await el!.evaluate(SETTLE_JS, { ...SETTLE_FRAMES, from: null })
    const [frame, stoppedAt] = await page.evaluate(() => [(window as any).frame, (window as any).stoppedAt])
    expect(box).toEqual({ x: 100, y: 220, width: 50, height: 50 })
    expect(stoppedAt).toBe(40)
    expect(frame).toBeGreaterThanOrEqual(40 + SETTLE_FRAMES.still)
    await page.close()
  })

  it('gives a scroll that has not begun a few frames to start, then waits for it to land', async () => {
    const page = await open(`<!doctype html><html><body style="margin:0">
      <div id="t" style="position:absolute;top:100px;left:100px;width:50px;height:50px"></div>
      <script>
        // Starts moving on the 6th frame from now, for 10 frames.
        let frame = 0
        const tick = () => { frame++; if (frame > 5 && frame <= 15) t.style.top = (100 + 4 * (frame - 5)) + 'px'; requestAnimationFrame(tick) }
        requestAnimationFrame(tick)
      </script>
    </body></html>`)
    const el = await page.$('#t')
    const box = await el!.evaluate(SETTLE_JS, { ...SETTLE_FRAMES, from: { x: 100, y: 100, width: 50, height: 50 } })
    expect(box).toEqual({ x: 100, y: 140, width: 50, height: 50 })
    await page.close()
  })

  it('aims after a smoothly animated scroll has landed, so the first press lands', async () => {
    // A page that animates its own scroll on the wheel, as smooth-scroll libraries do, over 24 frames.
    const page = await open(`<!doctype html><html><body style="margin:0">
      <div id="box" style="position:absolute;top:50px;left:50px;width:400px;height:300px;overflow-y:hidden">
        <div style="height:2000px;position:relative">
          <button id="t" style="position:absolute;top:1200px;left:100px;width:160px;height:40px" onclick="document.body.dataset.clicked='1'">Go</button>
        </div>
      </div>
      <script>
        const downs = []; window.downs = downs
        document.addEventListener('mousedown', e => downs.push(e.target.id || e.target.localName))
        let goal = 0, anim = null
        box.addEventListener('wheel', e => {
          e.preventDefault()
          goal = Math.max(0, Math.min(box.scrollHeight - box.clientHeight, goal + e.deltaY))
          if (anim) return
          const from = box.scrollTop; let f = 0
          const step = () => { f++; box.scrollTop += (goal - box.scrollTop) / Math.max(1, 24 - f); if (f < 24 && Math.abs(goal - box.scrollTop) >= 1) anim = requestAnimationFrame(step); else { box.scrollTop = goal; anim = null } }
          anim = requestAnimationFrame(step)
        }, { passive: false })
      </script>
    </body></html>`)
    const cursor = createCursor({ driver: fromPlaywright(page), seed: 5, start: { x: 200, y: 200 } })
    await cursor.click('#t')
    expect(await page.evaluate(() => document.body.dataset.clicked)).toBe('1')
    expect(await page.evaluate(() => (window as any).downs)).toEqual(['t'])
    await page.close()
  })

  it('types the text exactly when the host stalls between a keydown and its keyup and the page repeats the key', async () => {
    // The page repeats a key held past 500 ms, as Camoucat does (Chromium does not repeat a sent key).
    const page = await open(`<!doctype html><html><body><input id="f" style="width:300px">
      <script>
        let held = null
        f.addEventListener('keydown', (e) => {
          if (e.key.length !== 1) return
          clearInterval(held?.timer)
          const key = e.key
          held = { key, timer: setTimeout(() => (held.timer = setInterval(() => (f.value += key, window.repeats = (window.repeats ?? 0) + 1), 31)), 500) }
        })
        f.addEventListener('keyup', (e) => { if (held?.key === e.key) { clearTimeout(held.timer); clearInterval(held.timer); held = null } })
      </script></body></html>`)
    try {
      const driver = fromPlaywright(page)
      let downs = 0
      const stalling = {
        ...driver,
        async down(key: string) {
          await driver.down(key)
          // Once the 4th keydown is in the page, the event loop blocks for 650 ms, before its keyup can be sent.
          if (++downs === 4) for (const end = Date.now() + 650; Date.now() < end; );
        },
      }
      const cursor = createCursor(stalling, { seed: 3, settings: { typing: { mistakeMultiplier: 0 } } })
      await cursor.type('Synthetic answer 7.6', '#f')
      expect(await page.evaluate(() => (window as any).repeats ?? 0)).toBeGreaterThan(0)
      expect(await page.inputValue('#f')).toBe('Synthetic answer 7.6')
    } finally {
      await page.close()
    }
  })

  it('finishes a click whose press leaves the page (a submit, a link)', async () => {
    const page = await open(`<!doctype html><html><body><button id="go" style="margin:200px;width:120px;height:40px" onclick="location.reload()">Go</button></body></html>`)
    try {
      const reloaded = page.waitForEvent('load')
      await createCursor(fromPlaywright(page), { seed: 4 }).click('#go')
      await reloaded
    } finally {
      await page.close()
    }
  })

  // The page loses the 3rd character key, as a page busy with another key can.
  const LOSE_THIRD = `<script>let n = 0; document.addEventListener('keydown', (e) => { if (e.key.length === 1 && ++n === 3) e.preventDefault() }, true)</script>`
  const TEXT = 'Synthetic answer 7.6'
  const typeInto = async (page: Page) => createCursor(fromPlaywright(page), { seed: 3, settings: { typing: { mistakeMultiplier: 0 } } }).type(TEXT)

  it('retypes a key the page lost in an editor (contenteditable)', async () => {
    const page = await open(`<!doctype html><html><body><div id="ed" contenteditable style="width:300px;min-height:30px"></div>${LOSE_THIRD}</body></html>`)
    try {
      await page.focus('#ed')
      expect(await typeInto(page)).toEqual({ verified: true })
      expect(await page.innerText('#ed')).toBe(TEXT)
    } finally {
      await page.close()
    }
  })

  it('retypes a key the page lost in a field inside a shadow root', async () => {
    const page = await open(`<!doctype html><html><body><x-field></x-field><script>
      customElements.define('x-field', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<input id="f">' } })
    </script>${LOSE_THIRD}</body></html>`)
    try {
      await page.locator('x-field input').focus()
      expect(await typeInto(page)).toEqual({ verified: true })
      expect(await page.locator('x-field input').inputValue()).toBe(TEXT)
    } finally {
      await page.close()
    }
  })

  it('retypes a key the page lost in a field in a frame of another origin', async () => {
    const inner = `<!doctype html><input id="f">${LOSE_THIRD}`.replace(/"/g, '&quot;')
    const page = await open(`<!doctype html><html><body><iframe sandbox="allow-scripts" srcdoc="${inner}" style="width:400px;height:100px"></iframe></body></html>`)
    try {
      const field = page.frameLocator('iframe').locator('#f')
      await field.focus()
      expect(await typeInto(page)).toEqual({ verified: true })
      expect(await field.inputValue()).toBe(TEXT)
    } finally {
      await page.close()
    }
  })

  it('says it could not read a field in a closed shadow root', async () => {
    const page = await open(`<!doctype html><html><body><x-closed></x-closed><script>
      customElements.define('x-closed', class extends HTMLElement { constructor() { super(); const r = this.attachShadow({ mode: 'closed' }); r.innerHTML = '<input>'; this.focusInner = () => r.querySelector('input').focus() } })
    </script></body></html>`)
    try {
      await page.evaluate(() => (document.querySelector('x-closed') as any).focusInner())
      const result = await typeInto(page)
      expect(result.verified).toBe(false)
      expect(result.reason).toMatch(/no text field has the focus/)
    } finally {
      await page.close()
    }
  })
})

