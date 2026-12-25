import { describe, expect, it } from 'vitest'
import { generateWheelPath } from '../src/motion/wheel-model.js'
import { makeRng } from '../src/rng.js'

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

describe('mouse wheel model', () => {
  it('notched: whole 100 px notches, nearest count, at least one', () => {
    for (const [d, n] of [[1000, 10], [-340, 3], [30, 1], [-60, 1], [149, 1], [151, 2]]) {
      const ev = generateWheelPath(d, makeRng(1))
      expect(ev.reduce((s, e) => s + e.deltaY, 0)).toBe(Math.sign(d) * n * 100)
      for (const e of ev) expect(e.deltaY % 100 === 0 && Math.sign(e.deltaY) === Math.sign(d)).toBe(true)
    }
    expect(generateWheelPath(0.3, makeRng(1))).toEqual([])
  })

  it('notched: a scroll to a target flicks short strokes, re-gripping between them', () => {
    const strokes: number[] = []
    const regrips: number[] = []
    const durations: number[] = []
    let events = 0
    let batched = 0
    for (let seed = 0; seed < 40; seed++) {
      const ev = generateWheelPath(6800, makeRng(seed))
      durations.push(ev.slice(0, -1).reduce((s, e) => s + e.deltaTime, 0))
      let notches = 0
      for (const e of ev) {
        notches += Math.abs(e.deltaY) / 100
        // Re-grips are drawn >= 50 ms; within a flick, events are one or two frames apart.
        if (e.deltaTime >= 40) {
          regrips.push(e.deltaTime)
          strokes.push(notches)
          notches = 0
        } else expect([16, 17, 33, 34]).toContain(e.deltaTime)
        events++
        if (Math.abs(e.deltaY) > 100) batched++
      }
    }
    // Recorded scrolls to a target (find-and-click, scroll-box-accept, shop-flow):
    // strokes of 5/8/12 notches (p10/50/90), re-grips median 125 ms, a third of
    // events carry 2+ notches, and 68-69 notches took 1.7-1.9 s.
    expect(median(strokes)).toBeGreaterThanOrEqual(6)
    expect(median(strokes)).toBeLessThanOrEqual(11)
    expect(median(regrips)).toBeGreaterThan(100)
    expect(median(regrips)).toBeLessThan(160)
    expect(batched / events).toBeGreaterThan(0.2)
    expect(batched / events).toBeLessThan(0.45)
    expect(median(durations)).toBeGreaterThan(1400)
    expect(median(durations)).toBeLessThan(2600)
  })

  it('notched: strokeScale shrinks a flick to cover the page px a recorded one does', () => {
    const strokes = (strokeScale: number) => {
      const out: number[] = []
      for (let seed = 0; seed < 40; seed++) {
        let notches = 0
        for (const e of generateWheelPath(6800, makeRng(seed), { strokeScale })) {
          notches += Math.abs(e.deltaY) / 100
          if (e.deltaTime >= 40) {
            out.push(notches)
            notches = 0
          }
        }
      }
      return median(out)
    }
    // A page that moves 132 px a notch wants ~0.76 of the notches a flick.
    expect(strokes(0.76) / strokes(1)).toBeGreaterThan(0.6)
    expect(strokes(0.76) / strokes(1)).toBeLessThan(0.9)
    expect(generateWheelPath(6800, makeRng(3), { strokeScale: 1 })).toEqual(generateWheelPath(6800, makeRng(3)))
  })

  it('notched: a scroll of a few notches is nudged, a lone notch first', () => {
    const gaps: number[] = []
    for (let seed = 0; seed < 200; seed++) {
      const ev = generateWheelPath(500, makeRng(seed))
      // Recorded short scrolls all open with one notch, then a re-grip.
      expect(ev[0].deltaY).toBe(100)
      expect(ev[0].deltaTime).toBeGreaterThanOrEqual(45)
      gaps.push(...ev.slice(0, -1).map((e) => e.deltaTime))
    }
    // Recorded bursts of 4-6 notches: event gaps p10/50/90 16/47/78 ms.
    const sorted = [...gaps].sort((a, b) => a - b)
    expect(sorted[Math.floor(sorted.length / 10)]).toBeLessThanOrEqual(17)
    expect(median(gaps)).toBeGreaterThan(40)
    expect(median(gaps)).toBeLessThan(75)
  })

  it('macos: 16 px lines in 20 ms frames; a re-grip within 150 ms keeps the speed', () => {
    let carried = 0
    let restarted = 0
    for (let seed = 0; seed < 30; seed++) {
      const ev = generateWheelPath(-4000, makeRng(seed), { style: 'macos' })
      expect(ev.reduce((s, e) => s + e.deltaY, 0)).toBe(-250 * 16)
      expect(ev[0].deltaY).toBe(-16)
      for (let i = 0; i + 1 < ev.length; i++) {
        expect(Math.abs(ev[i].deltaY % 16)).toBe(0)
        expect(Math.abs(ev[i].deltaY)).toBeLessThanOrEqual(13 * 16)
        if (ev[i].deltaTime === 20 || ev[i].deltaTime === 40) continue
        // Recorded on macOS: after <= 140 ms the next stroke starts at the last
        // frame's lines or one fewer; after 160+ ms, at one line.
        if (ev[i].deltaTime <= 150) {
          carried++
          // The scroll's last event sends only what is left.
          if (i + 2 < ev.length) expect(Math.abs(ev[i + 1].deltaY)).toBeGreaterThanOrEqual(Math.abs(ev[i].deltaY) - 16)
        } else {
          restarted++
          expect(ev[i + 1].deltaY).toBe(-16)
        }
      }
    }
    expect(carried).toBeGreaterThan(0)
    expect(restarted).toBeGreaterThan(0)
  })

  it('notched: no event carries more than maxDelta; the notches past it go in the next frames', () => {
    // Big flicks land many notches in one 60 Hz frame; a 300 px screen takes at most 2 a notch event.
    let merged = 0
    for (let seed = 0; seed < 60; seed++) {
      const free = generateWheelPath(6800, makeRng(seed), { strokeScale: 2 })
      const ev = generateWheelPath(6800, makeRng(seed), { strokeScale: 2, maxDelta: 300 - 100 })
      merged += free.filter((e) => Math.abs(e.deltaY) > 200).length
      expect(ev.reduce((s, e) => s + e.deltaY, 0)).toBe(free.reduce((s, e) => s + e.deltaY, 0))
      for (const e of ev) expect(Math.abs(e.deltaY)).toBeLessThanOrEqual(200)
      // Spread over frames, a frame or more apart: no event is sent sooner after another.
      for (const e of ev) expect(e.deltaTime).toBeGreaterThanOrEqual(16)
      // The scroll takes no less time than without the limit.
      const span = (xs: typeof ev) => xs.reduce((s, e) => s + e.deltaTime, 0)
      expect(span(ev)).toBeGreaterThanOrEqual(span(free))
    }
    expect(merged).toBeGreaterThan(20)
    // A limit no frame reaches changes nothing, and one smaller than a notch still sends whole notches.
    expect(generateWheelPath(6800, makeRng(3), { maxDelta: 1e6 })).toEqual(generateWheelPath(6800, makeRng(3)))
    for (const e of generateWheelPath(-900, makeRng(3), { maxDelta: 40 })) expect(e.deltaY).toBe(-100)
  })

  it('macos: no event carries more than maxDelta, and the lines past it come later', () => {
    for (let seed = 0; seed < 30; seed++) {
      const ev = generateWheelPath(-4000, makeRng(seed), { style: 'macos', maxDelta: 100 })
      expect(ev.reduce((s, e) => s + e.deltaY, 0)).toBe(-250 * 16)
      for (const e of ev) expect(Math.abs(e.deltaY)).toBeLessThanOrEqual(6 * 16)
    }
  })

  it('is deterministic per seed', () => {
    expect(generateWheelPath(777, makeRng(5))).toEqual(generateWheelPath(777, makeRng(5)))
    expect(generateWheelPath(777, makeRng(5), { style: 'macos' })).toEqual(
      generateWheelPath(777, makeRng(5), { style: 'macos' }),
    )
  })
})
