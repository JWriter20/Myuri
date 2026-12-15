import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync } from 'node:fs'
import { chromium, type Browser, type Page } from 'playwright-core'
import { HIT_TEST_JS } from '../src/page-functions.js'

const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath())
  } catch {
    return false
  }
})()

describe.skipIf(!hasChromium)('hit test', () => {
  let browser: Browser
  let page: Page
  beforeAll(async () => {
    browser = await chromium.launch()
    page = await browser.newPage()
  })
  afterAll(() => browser?.close())

  // SmartRecruiters' Add: an icon slotted into a shadow <button>. Up through parents the icon belongs to the
  // light-DOM host, never the button it is drawn in.
  it('counts a slotted icon as the button it is drawn in', async () => {
    await page.setContent(`<x-button><span>Add</span><x-icon slot="icon"></x-icon></x-button><script>
      customElements.define('x-button', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<button><slot name="icon"></slot><slot></slot></button>' } })
      customElements.define('x-icon', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<svg width="40" height="40"><rect width="40" height="40"/></svg>' } })
    </script>`)
    const icon = (await page.locator('x-icon').boundingBox())!
    const at = { x: icon.x + icon.width / 2, y: icon.y + icon.height / 2, pressing: true }
    expect(await page.locator('x-button >> button').evaluate(HIT_TEST_JS, at)).toBeNull()
  })
})
