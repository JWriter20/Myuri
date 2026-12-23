import { type ResolvedDriver } from './drivers/types.js'
import type { BoundingBox, ViewportSize } from './math.js'
import { SETTLE_FRAMES } from './actions.js'
import { BOX_JS, FRAMES_JS, onSelector } from './page-functions.js'

/**
 * The Cursor's reads of the page, each one `driver.evaluate`, so a driver
 * needs no selector engine. Selectors are resolved in the page
 * (`RESOLVE_SELECTOR_JS`: CSS through open shadow roots, `a >> b` into a's
 * shadow root, `a >>> b` into a's same-origin iframe, XPath with `xpath=` or a
 * leading `/` or `(`). Geometry is in the top page's viewport, where mouse
 * input is dispatched.
 */

/** Viewport dimensions, robust to quirks mode and null-viewport fingerprints. */
export async function viewportOf(driver: ResolvedDriver): Promise<ViewportSize> {
  const vp = await driver.evaluate(
    () => ({
      width: window.innerWidth || document.documentElement.clientWidth,
      height: window.innerHeight || document.documentElement.clientHeight,
    }),
    null,
  )
  if (!vp || !vp.width || !vp.height) throw new Error('myuri: could not read viewport size')
  return vp
}

/** Bounding box of a selector in the top page's viewport, or null if it is not found or has no size. */
export async function boundingBoxOf(driver: ResolvedDriver, selector: string): Promise<BoundingBox | null> {
  return await driver.evaluate(onSelector(BOX_JS), { selector, arg: null })
}

/** The page's vertical scroll offset. */
export async function scrollOffsetOf(driver: ResolvedDriver): Promise<number> {
  return await driver.evaluate(() => window.scrollY, null)
}

/** Wait for the page to draw `frames` animation frames (`FRAMES_JS`), at most `timeout` ms. */
export async function nextFrames(driver: ResolvedDriver, frames: number, timeout: number = SETTLE_FRAMES.timeout): Promise<void> {
  await driver.evaluate(FRAMES_JS, { frames, timeout: Math.max(0, Math.min(timeout, SETTLE_FRAMES.timeout)) })
}

/**
 * Read `read` once a frame until it gives the same value `SETTLE_FRAMES.still`
 * frames in a row, or `SETTLE_FRAMES.timeout` ms pass. Returns the last value.
 */
export async function untilStill<V>(driver: ResolvedDriver, read: () => Promise<V>): Promise<V> {
  const deadline = performance.now() + SETTLE_FRAMES.timeout
  let last = await read()
  for (let same = 0; same < SETTLE_FRAMES.still && performance.now() < deadline; ) {
    await nextFrames(driver, 1)
    const now = await read()
    if (now === last) same++
    else {
      same = 0
      last = now
    }
  }
  return last
}

/** Look once a frame until the selector names an element with a size, or `timeout` ms pass. Returns whether it did. */
export async function waitForElement(driver: ResolvedDriver, selector: string, timeout: number): Promise<boolean> {
  const deadline = performance.now() + timeout
  for (;;) {
    if (driver.isClosed()) return false
    if (await boundingBoxOf(driver, selector)) return true
    if (performance.now() >= deadline) return false
    await nextFrames(driver, 1, deadline - performance.now())
  }
}
