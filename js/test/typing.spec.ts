import { describe, it, expect } from 'vitest'
import { HumanTyper, TypingMismatch, type TyperInput, type TypingClock } from '../src/typing/typer.js'
import { fieldHolds, repairOf } from '../src/typing/field-check.js'
import { KeystrokeTiming, strokesForText, needsShift, _internals } from '../src/typing/timing.js'
import { makeRng } from '../src/rng.js'
import { Cursor } from '../src/cursor.js'
import { defineDriver, type Driver, type PageFunction } from '../src/drivers/types.js'

interface Rec {
  t: number
  op: 'down' | 'up' | 'insert'
  key: string
}

/** A virtual clock; each input call can cost `latency` ms like a real driver round-trip. */
function virtualClock(): TypingClock & { t: number } {
  const clock = {
    t: 0,
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.t += ms
    },
  }
  return clock
}

function recordingInput(clock: { t: number }, latency = 0): { input: TyperInput; log: Rec[] } {
  const log: Rec[] = []
  const at = (op: Rec['op'], key: string) => {
    log.push({ t: clock.t, op, key })
    clock.t += latency
  }
  const input: TyperInput = {
    async down(key) {
      at('down', key)
    },
    async up(key) {
      at('up', key)
    },
    async insertText(text) {
      at('insert', text)
    },
  }
  return { input, log }
}

function typer(seed: number, opts: { mistakeMultiplier?: number; wpm?: number; latency?: number } = {}) {
  const clock = virtualClock()
  const { input, log } = recordingInput(clock, opts.latency)
  const t = new HumanTyper(input, {
    mistakeMultiplier: opts.mistakeMultiplier ?? 0,
    wpm: opts.wpm,
    rng: makeRng(seed),
    clock,
  })
  return { typer: t, log, clock }
}

/** Text produced by the recorded keydowns (Shift itself produces nothing). */
function reconstruct(log: Rec[]): string {
  let out: string[] = []
  for (const r of log) {
    if (r.op === 'insert') out.push(r.key)
    if (r.op !== 'down') continue
    if (r.key === 'Shift') continue
    if (r.key === 'Enter') out.push('\n')
    else if (r.key === 'Tab') out.push('\t')
    else if (r.key === 'Backspace') out = out.slice(0, -1)
    else out.push(r.key)
  }
  return out.join('')
}

/** Every key goes down and up alternately, and nothing is left held. */
function expectBalanced(log: Rec[]) {
  const held = new Set<string>()
  for (const r of log) {
    if (r.op === 'down') {
      expect(held.has(r.key), `${r.key} pressed twice at ${r.t}`).toBe(false)
      held.add(r.key)
    } else if (r.op === 'up') {
      expect(held.has(r.key), `${r.key} released while up at ${r.t}`).toBe(true)
      held.delete(r.key)
    }
  }
  expect([...held]).toEqual([])
}

const PARAGRAPH =
  'Hello Sarah, thanks for getting back to me so quickly. I have attached the ' +
  'updated draft (version 4) and would love your thoughts before Monday. The ' +
  'main change is in section two, where we now explain how the numbers were ' +
  'collected. Let me know if anything is unclear!'

describe('HumanTyper', () => {
  it('types plain text exactly with mistakes disabled', async () => {
    const { typer: t, log } = typer(1)
    await t.type('hello world')
    expect(reconstruct(log)).toBe('hello world')
    expectBalanced(log)
  })

  it('keeps emoji/astral characters as a single insert (regression: surrogate split)', async () => {
    const { typer: t, log } = typer(2)
    await t.type('a👍b')
    expect(log.filter((r) => r.op === 'insert').map((r) => r.key)).toEqual(['👍'])
    expect(reconstruct(log)).toBe('a👍b')
  })

  it('maps newline/tab to Enter/Tab keys (regression: raw control chars)', async () => {
    const { typer: t, log } = typer(3)
    await t.type('a\nb\tc')
    const keys = log.map((r) => r.key)
    expect(keys).toContain('Enter')
    expect(keys).toContain('Tab')
    expect(keys).not.toContain('\n')
    expect(keys).not.toContain('\t')
    expect(reconstruct(log)).toBe('a\nb\tc')
  })

  it('never types text that does not reconstruct to the target (regression: maxSteps)', async () => {
    for (let seed = 0; seed < 30; seed++) {
      const { typer: t, log } = typer(seed, { mistakeMultiplier: 5 })
      await t.type('Correctness, mostly!')
      expect(reconstruct(log)).toBe('Correctness, mostly!')
      expectBalanced(log)
    }
  })

  it('holds Shift for exactly the characters that need it', async () => {
    for (let seed = 0; seed < 20; seed++) {
      const { typer: t, log } = typer(seed, { mistakeMultiplier: 2 })
      await t.type('Hi NASA team: "Q4" results (50% up) are IN! ok?')
      let shift = false
      for (const r of log) {
        if (r.key === 'Shift') shift = r.op === 'down'
        else if (r.op === 'down') expect(shift, `Shift state at ${JSON.stringify(r.key)}`).toBe(needsShift(r.key))
      }
      expectBalanced(log)
    }
  })

  it('presses keys with real overlap (rollover) and plausible holds', async () => {
    const { typer: t, log } = typer(7, { wpm: 80 })
    await t.type(PARAGRAPH)
    const downs = log.filter((r) => r.op === 'down' && r.key !== 'Shift')
    const holds: number[] = []
    let overlaps = 0
    for (let i = 0; i < downs.length; i++) {
      const up = log.find((r) => r.op === 'up' && r.key === downs[i].key && r.t >= downs[i].t)!
      holds.push(up.t - downs[i].t)
      if (i + 1 < downs.length && up.t > downs[i + 1].t) overlaps++
    }
    holds.sort((a, b) => a - b)
    const median = holds[holds.length >> 1]
    // Recorded: letters ~100 ms, space ~80; rollover 35% of pairs.
    expect(median).toBeGreaterThan(65)
    expect(median).toBeLessThan(140)
    const rollover = overlaps / (downs.length - 1)
    expect(rollover).toBeGreaterThan(0.15)
    expect(rollover).toBeLessThan(0.6)
  })

  it('plays on an absolute clock: driver latency is not added to every gap', async () => {
    const plain = typer(11)
    await plain.typer.type(PARAGRAPH)
    const slow = typer(11, { latency: 4 })
    await slow.typer.type(PARAGRAPH)
    const span = (log: Rec[]) => log[log.length - 1].t - log[0].t
    // ~500 actions x 4 ms would add ~2 s if latency stacked; it should be absorbed.
    expect(span(slow.log) - span(plain.log)).toBeLessThan(200)
  })

  it('deleteAll with a modifier selects-all then deletes', async () => {
    const { typer: t, log } = typer(5)
    await t.deleteAll({ count: 0, selectAllModifier: 'Control' })
    const seq = log.map((r) => `${r.op}:${r.key}`)
    expect(seq[0]).toBe('down:Control')
    expect(seq.indexOf('down:a')).toBeGreaterThan(0)
    expect(seq.indexOf('down:a')).toBeLessThan(seq.indexOf('up:Control'))
    expect(seq.indexOf('up:Control')).toBeLessThan(seq.indexOf('down:Backspace'))
    expectBalanced(log)
  })

  it('releases held keys if the driver fails mid-typing', async () => {
    const clock = virtualClock()
    const { input, log } = recordingInput(clock)
    let n = 0
    const failing: TyperInput = {
      ...input,
      async down(key) {
        if (++n === 4) throw new Error('page closed')
        return input.down(key)
      },
    }
    const t = new HumanTyper(failing, { mistakeMultiplier: 0, rng: makeRng(1), clock })
    await expect(t.type('ABCDEF')).rejects.toThrow('page closed')
    expectBalanced(log)
  })
})

describe('KeystrokeTiming', () => {
  const longText = PARAGRAPH.repeat(4)

  it('hits the requested WPM', () => {
    for (const wpm of [40, 80, 120]) {
      const gaps: number[] = []
      for (let seed = 0; seed < 10; seed++) {
        const { downAt } = new KeystrokeTiming(wpm, makeRng(seed)).plan(strokesForText(longText))
        gaps.push((downAt[downAt.length - 1] - downAt[0]) / (downAt.length - 1))
      }
      const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length
      const target = 12000 / wpm
      expect(Math.abs(mean - target) / target, `wpm ${wpm}: mean gap ${mean}`).toBeLessThan(0.12)
    }
  })

  it('pauses inside a word rarely, and briefly', () => {
    const letter = (k: string) => /^[a-zA-Z]$/.test(k)
    const gaps: number[] = []
    for (let seed = 0; seed < 40; seed++) {
      const strokes = strokesForText(longText)
      const { downAt } = new KeystrokeTiming(80, makeRng(seed)).plan(strokes)
      for (let i = 1; i < strokes.length; i++) {
        const [a, b] = [strokes[i - 1].key, strokes[i].key]
        if (letter(a) && letter(b) && b === b.toLowerCase()) gaps.push(downAt[i] - downAt[i - 1])
      }
    }
    const share = (ms: number) => gaps.filter((g) => g > ms).length / gaps.length
    expect(share(1000)).toBeGreaterThan(0)
    expect(share(1000)).toBeLessThan(0.002)
    expect(share(600)).toBeLessThan(0.008)
  })

  it('types common English pairs faster than rare ones (FSU bigrams)', () => {
    const g = (a: string, b: string) => _internals.logGapMean({ key: a }, { key: b })
    expect(g('t', 'h')).toBeLessThan(g('t', 'k'))
    expect(g('i', 'n')).toBeLessThan(g('i', 'j'))
    // 10x more frequent pair -> ~0.71x the gap.
    expect(Math.exp(g('e', 'r') - g('e', 'k'))).toBeLessThan(0.8)
  })

  it('pauses at word starts, punctuation and before correcting a typo', () => {
    const g = (a: string, b: string) => _internals.logGapMean({ key: a }, { key: b })
    expect(g(' ', 't')).toBeGreaterThan(g('e', 't'))
    expect(g('e', ',')).toBeGreaterThan(g('e', 't'))
    expect(g('e', 'Backspace')).toBeGreaterThan(g('Backspace', 'Backspace'))
  })

  // Recorded (the same typist, five machines): a letter into a common mark is
  // ~2-2.5x a letter gap, into '@', ':', '?' or '!' ~3-4.7x (Shift included),
  // and out of a '.' or ',' into a letter ~0.9-1.5x.
  it('types common punctuation about as the recordings do', () => {
    const text = 'Hi Ada, mail me at ada@example.com. Is it ok? Yes: it works! See x.org/a-b, ok. '.repeat(3)
    const strokes = strokesForText(text)
    const isLetter = (k: string) => /^[a-zA-Z]$/.test(k)
    const isMark = (k: string) => k.length === 1 && !/^[a-zA-Z0-9 ]$/.test(k)
    const gaps = new Map<string, number[]>()
    for (let seed = 0; seed < 100; seed++) {
      const { downAt } = new KeystrokeTiming(80, makeRng(seed)).plan(strokes)
      const chars = strokes.map((s, i) => [s.key, downAt[i]] as const).filter(([k]) => k.length === 1)
      for (let i = 1; i < chars.length; i++) {
        const [a, ta] = chars[i - 1]
        const [b, tb] = chars[i]
        const pair = isLetter(a) && isLetter(b) ? 'LL' : isLetter(a) && isMark(b) ? `L${b}` : isMark(a) && isLetter(b) ? `${a}L` : null
        if (pair) gaps.set(pair, [...(gaps.get(pair) ?? []), tb - ta])
      }
    }
    const median = (v: number[]) => [...v].sort((x, y) => x - y)[v.length >> 1]
    const ratio = (pair: string) => median(gaps.get(pair)!) / median(gaps.get('LL')!)
    // Recorded (the same typist, five machines): a letter into a common mark is
    // ~2-2.5x a letter gap, into '@', ':', '?' or '!' ~3-4.7x (Shift included),
    // and out of a mark into a letter ~0.9-1.5x.
    for (const p of [...',.-/']) expect(ratio(`L${p}`), p).toBeGreaterThan(2)
    for (const p of [...',.-/']) expect(ratio(`L${p}`), p).toBeLessThan(2.5)
    for (const p of [...'@:?!']) expect(ratio(`L${p}`), p).toBeGreaterThan(3)
    for (const p of [...'@:?!']) expect(ratio(`L${p}`), p).toBeLessThan(4.7)
    for (const p of [...'.-/@']) expect(ratio(`${p}L`), p).toBeGreaterThan(0.9)
    for (const p of [...'.-/@']) expect(ratio(`${p}L`), p).toBeLessThan(1.5)
    // A rare symbol keeps the slower fit.
    const g = (a: string, b: string) => _internals.logGapMean({ key: a }, { key: b })
    expect(g('e', '$')).toBeGreaterThan(g('e', '@'))
  })

  it('is deterministic for a seed', () => {
    const a = new KeystrokeTiming(80, makeRng(42)).plan(strokesForText('Same seed.'))
    const b = new KeystrokeTiming(80, makeRng(42)).plan(strokesForText('Same seed.'))
    expect(a).toEqual(b)
  })
})

// Regression: an AZERTY typo slip generated 'é', Playwright's press() threw
// "Unknown key" and typing aborted mid-field ("jane@" instead of the full email).
describe('driver key routing (un-pressable code points)', () => {
  it('defineDriver routes non-US-layout single code points through insertText', async () => {
    const calls: string[] = []
    const resolved = defineDriver({
      async move() {},
      async click() {},
      async down() {},
      async up() {},
      async wheel() {},
      async press(k) { calls.push(`press:${k}`) },
      async insertText(t) { calls.push(`insert:${t}`) },
      async evaluate<A, R>(_fn: PageFunction<A, R>, _arg: A): Promise<R> { return undefined as R },
    })
    for (const key of ['é', 'a', '@', 'Enter', '👍']) await resolved.press(key)
    expect(calls).toEqual(['insert:é', 'press:a', 'press:@', 'press:Enter', 'insert:👍'])
  })

  it('cursor.type completes accented text against a US-layout-strict keyboard', async () => {
    let text = ''
    const NAMED = new Set(['Enter', 'Tab', 'Backspace', 'Shift'])
    const strictDriver: Driver = {
      async move() {},
      async click() {},
      async down(key) {
        if (NAMED.has(key)) {
          if (key === 'Backspace') text = text.slice(0, -1)
          return
        }
        // Mimic Playwright: only printable US-layout ASCII is a key.
        if (!/^[\x20-\x7e]$/.test(key)) throw new Error(`keyboard.down: Unknown key: "${key}"`)
        text += key
      },
      async up() {},
      async wheel() {},
      async press() {
        throw new Error('typing should use down/up')
      },
      async insertText(t) { text += t },
      async evaluate<A, R>(_fn: PageFunction<A, R>, _arg: A): Promise<R> { return undefined as R },
    }
    const cursor = new Cursor(strictDriver, {
      seed: 42,
      settings: { typing: { mistakeMultiplier: 4, wpm: 2000 } },
    })
    await cursor.type('josé@example.com')
    expect(text).toBe('josé@example.com')
  })
})

/**
 * A text field in a browser that repeats the last key pressed while it is held
 * past 500 ms, every 31.25 ms (Camoucat's Windows timing), on a virtual clock.
 * `stallAt(n, key)` is how long the host stalls right after sending the nth
 * keydown (Shift not counted), before anything else.
 */
function repeatingField(clock: { t: number }, stallAt: (n: number, key: string) => number = () => 0) {
  const field = { text: '', downs: 0, repeated: 0, backspaces: 0 }
  let last: { key: string; at: number } | null = null
  // The repeats the held key typed until now, and it stops repeating.
  const stopRepeat = () => {
    if (!last) return
    const held = clock.t - last.at
    const repeats = held > 500 ? Math.floor((held - 500) / 31.25) + 1 : 0
    for (let i = 0; i < repeats; i++) typeKey(last.key)
    field.repeated += repeats
    last = null
  }
  const typeKey = (key: string) => {
    if (key === 'Backspace') {
      field.text = Array.from(field.text).slice(0, -1).join('')
      field.backspaces++
    } else if (key === 'Enter') field.text += '\n'
    else if (key.length === 1) field.text += key
  }
  const input: TyperInput = {
    async down(key) {
      if (key === 'Shift') return
      stopRepeat()
      typeKey(key)
      last = { key, at: clock.t }
      clock.t += stallAt(++field.downs, key)
    },
    async up(key) {
      if (last?.key === key) stopRepeat()
    },
    async insertText(text) {
      field.text += text
    },
    async text() {
      return field.text
    },
  }
  return { input, field }
}

describe('a host that stalls between a keydown and its keyup', () => {
  const TEXT = 'Synthetic answer 7.6'

  it('leaves the field holding exactly the text when the browser repeated the held key', async () => {
    for (const n of [1, 3, 9, 15]) {
      const clock = virtualClock()
      // A 588 ms stall after the nth keydown, as a blocked event loop can hold a key.
      const { input, field } = repeatingField(clock, (i) => (i === n ? 588 : 0))
      const chars: string[] = []
      await new HumanTyper(input, { mistakeMultiplier: 0, rng: makeRng(4), clock, onCharacter: (c) => chars.push(c) }).type(TEXT)
      expect(field.repeated, `stall at key ${n}`).toBeGreaterThan(0)
      expect(field.text).toBe(TEXT)
      // The characters retyped by the fix are reported as typed too.
      expect(chars.join('')).toBe(TEXT + TEXT.slice(n))
    }
  })

  it('corrects a typo from what the field holds, not by a count of what was typed', async () => {
    // Seeds whose typing makes a typo; the stall falls on the last key before the correction.
    let corrected = 0
    for (let seed = 0; seed < 40; seed++) {
      const probe = repeatingField(virtualClock())
      const log: string[] = []
      const down = async (k: string) => {
        if (k !== 'Shift') log.push(k)
        await probe.input.down(k)
      }
      await new HumanTyper({ ...probe.input, down }, { mistakeMultiplier: 3, rng: makeRng(seed), clock: virtualClock() }).type(TEXT)
      const firstBackspace = log.indexOf('Backspace')
      if (firstBackspace < 1) continue
      const clock = virtualClock()
      const { input, field } = repeatingField(clock, (i) => (i === firstBackspace ? 588 : 0))
      await new HumanTyper(input, { mistakeMultiplier: 3, rng: makeRng(seed), clock }).type(TEXT)
      expect(field.repeated, `seed ${seed}`).toBeGreaterThan(0)
      expect(field.text, `seed ${seed}`).toBe(TEXT)
      corrected++
    }
    expect(corrected).toBeGreaterThan(5)
  })

  it('sends a keyup on the typing clock, not once the page has handled the keydown', async () => {
    const clock = virtualClock()
    const sent: [string, string, number][] = []
    let page = Promise.resolve()
    // A busy page: each key takes 600 ms to handle, one after another; a send is answered once it is handled.
    const busy = (op: string) => async (key: string) => {
      sent.push([op, key, clock.t])
      page = page.then(() => new Promise<void>((r) => setTimeout(() => ((clock.t += 600), r()))))
      await page
    }
    const t = new HumanTyper({ down: busy('down'), up: busy('up') }, { mistakeMultiplier: 0, rng: makeRng(2), clock })
    await t.type('Apt 3B')
    const downs = new Map<string, number>()
    for (const [op, key, at] of sent) {
      if (op === 'down') downs.set(key, at)
      else expect(at - downs.get(key)!, key).toBeLessThan(400)
    }
  })

  it('leaves alone a field that shows its text in capitals', async () => {
    const clock = virtualClock()
    const { input, field } = repeatingField(clock)
    const capitals: TyperInput = { ...input, text: async () => field.text.toUpperCase() }
    const result = await new HumanTyper(capitals, { mistakeMultiplier: 3, rng: makeRng(7), clock }).type('abc def')
    expect(field.text).toBe('abc def')
    expect(result).toEqual({ verified: true })
  })
})

/** A field that loses the nth keydown (Shift not counted), as a page busy with another key can. */
function droppingField(lose: number) {
  const field = { text: '', downs: 0 }
  const input: TyperInput = {
    async down(key) {
      if (key === 'Shift' || ++field.downs === lose) return
      if (key === 'Backspace') field.text = Array.from(field.text).slice(0, -1).join('')
      else if (key.length === 1) field.text += key
    },
    async up() {},
    async text() {
      return field.text
    },
  }
  return { input, field }
}

/**
 * A field whose page keeps only digits and shows them through `mask`, with `#`
 * for a digit: Backspace takes the last digit. Losing the nth keydown is
 * optional.
 */
function maskedField(mask: string, lose = 0) {
  let digits = ''
  let downs = 0
  const shown = () => {
    let out = ''
    let d = 0
    for (const c of mask) {
      if (d === digits.length) break
      out += c === '#' ? digits[d++] : c
    }
    return out
  }
  const input: TyperInput = {
    async down(key) {
      if (key === 'Shift' || ++downs === lose) return
      if (key === 'Backspace') digits = digits.slice(0, -1)
      else if (/^[0-9]$/.test(key) && digits.length < mask.split('#').length - 1) digits += key
    },
    async up() {},
    async text() {
      return shown()
    },
  }
  return { input, shown }
}

/**
 * A page of one-character boxes, each passing the focus on once it holds a character (a code entry), or, with `thief`, a single
 * field the page takes the focus from after the nth keydown or insert (with `steal`, after the nth reading of the field). Keys
 * and inserted text go to the focused element, as in a browser.
 */
function focusedPage(boxes: number, opts: { thief?: number; lose?: number; steal?: number } = {}) {
  // One slot more, for the element that takes the focus.
  const fields = Array.from({ length: boxes + 1 }, () => '')
  let focus = 0
  let downs = 0
  let reads = 0
  const keys: { key: string; at: number }[] = []
  const key = (key: string) => {
    keys.push({ key, at: focus })
    if (++downs === opts.lose) return
    if (key === 'Backspace') fields[focus] = Array.from(fields[focus]).slice(0, -1).join('')
    else if (Array.from(key).length === 1) {
      fields[focus] += key
      if (boxes > 1 && focus < boxes - 1) focus++
    }
    if (downs === opts.thief) focus = boxes
  }
  const input: TyperInput = {
    async down(k) {
      if (k !== 'Shift') key(k)
    },
    async up() {},
    async insertText(text) {
      key(text)
    },
    async text() {
      return fields[focus]
    },
    async field() {
      const read = { key: String(focus), text: fields[focus] }
      if (++reads === opts.steal) focus = boxes
      return read
    },
  }
  return { input, fields, keys }
}

describe('the field it began typing in', () => {
  it('types the whole code into boxes that pass the focus on, with no key more', async () => {
    const { input, fields, keys } = focusedPage(8)
    const result = await new HumanTyper(input, { mistakeMultiplier: 0, rng: makeRng(3), clock: virtualClock() }).type('H4FTZIW7')
    expect(fields.join('')).toBe('H4FTZIW7')
    expect(keys.map((k) => k.key)).toEqual(Array.from('H4FTZIW7'))
    expect(result).toEqual({ verified: false, reason: 'focus moved' })
  })

  it('still retypes a key a single field lost', async () => {
    const { input, fields } = focusedPage(1, { lose: 3 })
    const result = await new HumanTyper(input, { mistakeMultiplier: 0, rng: makeRng(4), clock: virtualClock() }).type('Synthetic')
    expect(fields[0]).toBe('Synthetic')
    expect(result).toEqual({ verified: true })
  })

  it('sends no fix into an element that took the focus', async () => {
    // The first key is lost, then the page moves the focus: the fix that key needs would land in the other element.
    const { input, keys } = focusedPage(1, { lose: 1, thief: 4 })
    const result = await new HumanTyper(input, { mistakeMultiplier: 0, rng: makeRng(4), clock: virtualClock() }).type('Synthetic')
    expect(keys.filter((k) => k.at !== 0).map((k) => k.key)).toEqual(Array.from('hetic'))
    expect(result).toEqual({ verified: false, reason: 'focus moved' })
  })

  it('sends not even the first key of a fix into an element that took the focus', async () => {
    // A key is lost; the page takes the focus right after the reading that finds it missing, before the fix's first Backspace.
    const { input, fields, keys } = focusedPage(1, { lose: 3, steal: 2 })
    const result = await new HumanTyper(input, { mistakeMultiplier: 0, rng: makeRng(4), clock: virtualClock() }).type('Synthetic')
    expect(keys.filter((k) => k.at !== 0)).toEqual([])
    expect(fields[1]).toBe('')
    expect(result).toEqual({ verified: false, reason: 'focus moved' })
  })

  it('sends no inserted key of a fix into an element that took the focus', async () => {
    // No US key types these: the fix retypes them as inserts. The page takes the focus after the fix's first insert.
    const { input, fields, keys } = focusedPage(1, { lose: 2, thief: 7 })
    const result = await new HumanTyper(input, { mistakeMultiplier: 0, rng: makeRng(4), clock: virtualClock() }).type('éèêë')
    expect(keys.map((k) => k.key)).toEqual(['é', 'è', 'ê', 'ë', 'Backspace', 'Backspace', 'è'])
    expect(fields).toEqual(['éè', ''])
    expect(result).toEqual({ verified: false, reason: 'focus moved' })
  })

  it("keeps checking a driver's own fieldText when it reads null", async () => {
    // A driver that reads the field its own way cannot tell nothing focused from a field it cannot read: same key either way.
    const texts: (string | null)[] = ['ab', null, 'abc']
    const driver = defineDriver({
      async move() {},
      async click() {},
      async down() {},
      async up() {},
      async wheel() {},
      async press() {},
      async evaluate<A, R>(_fn: PageFunction<A, R>, _arg: A): Promise<R> { throw new Error('reads its own way') },
      async fieldText() { return texts.shift()! },
    })
    expect([await driver.field(), await driver.field(), await driver.field()]).toEqual([
      { key: '', text: 'ab' },
      { key: '', text: null },
      { key: '', text: 'abc' },
    ])
  })
})

describe('the field holds exactly the text', () => {
  it('retypes a key the page lost', async () => {
    for (const lose of [2, 7, 12, 19]) {
      const { input, field } = droppingField(lose)
      const result = await new HumanTyper(input, { mistakeMultiplier: 0, rng: makeRng(4), clock: virtualClock() }).type('Synthetic answer 7.6')
      expect(field.text, `lost key ${lose}`).toBe('Synthetic answer 7.6')
      expect(result.verified).toBe(true)
    }
  })

  it('takes a phone mask\'s formatting as the text, and retypes a digit the page lost', async () => {
    const clean = maskedField('(###) ###-####')
    await new HumanTyper(clean.input, { mistakeMultiplier: 0, rng: makeRng(5), clock: virtualClock() }).type('5551234567')
    expect(clean.shown()).toBe('(555) 123-4567')
    const lossy = maskedField('(###) ###-####', 6)
    const result = await new HumanTyper(lossy.input, { mistakeMultiplier: 0, rng: makeRng(5), clock: virtualClock() }).type('5551234567')
    expect(lossy.shown()).toBe('(555) 123-4567')
    expect(result).toEqual({ verified: true })
  })

  it('takes a date mask\'s formatting as the text when it is typed with or without its slashes', async () => {
    for (const text of ['12252026', '12/25/2026']) {
      const lossy = maskedField('##/##/####', 3)
      await new HumanTyper(lossy.input, { mistakeMultiplier: 0, rng: makeRng(6), clock: virtualClock() }).type(text)
      expect(lossy.shown(), text).toBe('12/25/2026')
    }
  })

  it('says so when the field cannot be read, and throws when the page keeps changing it', async () => {
    const { input } = droppingField(0)
    const unread = await new HumanTyper({ ...input, text: async () => null }, { mistakeMultiplier: 0, rng: makeRng(1), clock: virtualClock() }).type('abc')
    expect(unread.verified).toBe(false)
    expect(unread.reason).toMatch(/no text field has the focus/)
    const stuck: TyperInput = { ...input, text: async () => 'zzz' }
    await expect(new HumanTyper(stuck, { mistakeMultiplier: 0, rng: makeRng(1), clock: virtualClock() }).type('abc')).rejects.toThrow(TypingMismatch)
  })

  it('compares a field with the text as the page formats it', () => {
    const holds: [string, string][] = [['(555) 123-4567', '5551234567'], ['5551234567', '555-123-4567'], ['12/25/2026', '12252026'], ['ABC DEF', 'abc def'], ['(555) 123-', '555123'], ['$1,250', '1250'], ['+1 (555) 123-4567', '15551234567']]
    const differs: [string, string][] = [['Synnnnnthetic', 'Synthetic'], ['Syntetic', 'Synthetic'], ['(555) 123-456', '5551234567'], ['1225/2026', '12/25/2026'], ['abc', 'Abc'], ['ab', 'a b'], ['abcx', 'abc'],
      // An emoji or other symbol is typed, not the page's formatting.
      ['ok', 'ok 😀😁'], ['ok 😀', 'ok'], ['hi', 'hi ©'], ['hi^', 'hi']]
    for (const [a, w] of holds) expect(fieldHolds(a, w), `${a} / ${w}`).toBe(true)
    for (const [a, w] of differs) expect(fieldHolds(a, w), `${a} / ${w}`).toBe(false)
    expect(repairOf('Synnnnnthetic', 'Synthetic')).toEqual({ backspaces: 10, retype: 'thetic' })
    expect(repairOf('(555) 1233-4567', '5551234567')).toEqual({ backspaces: 6, retype: '4567' })
    expect(repairOf('(555) 123-456', '5551234567')).toEqual({ backspaces: 0, retype: '7' })
  })
})

describe('Cursor.key', () => {
  it('inserts a key no US key produces, as typing does', async () => {
    const sent: string[] = []
    const driver: Driver = {
      async move() {},
      async click() {},
      async down(k) {
        sent.push(`down:${k}`)
      },
      async up(k) {
        sent.push(`up:${k}`)
      },
      async insertText(t) {
        sent.push(`insert:${t}`)
      },
      async wheel() {},
      async press() {
        throw new Error('a key goes through down/up')
      },
      async evaluate<A, R>(_fn: PageFunction<A, R>, _arg: A): Promise<R> {
        return null as R
      },
    }
    const cursor = new Cursor(driver, { seed: 2 })
    await cursor.key('é')
    await cursor.key('😀')
    expect(sent).toEqual(['insert:é', 'insert:😀'])
  })

  it('presses a chord with its keyup on the typing clock, not once the page handled the keydown', async () => {
    const sent: string[] = []
    let page = Promise.resolve()
    const busy = (op: string) => async (key: string) => {
      sent.push(`${op}:${key}`)
      // A busy page: each key is answered once the page has handled it, one after another.
      page = page.then(() => new Promise<void>((r) => setTimeout(r, 300)))
      await page
    }
    const driver: Driver = {
      async move() {},
      async click() {},
      down: busy('down'),
      up: busy('up'),
      async wheel() {},
      async press() {
        throw new Error('a key goes through down/up')
      },
      async evaluate<A, R>(_fn: PageFunction<A, R>, _arg: A): Promise<R> {
        return null as R
      },
    }
    const cursor = new Cursor(driver, { seed: 5 })
    const start = performance.now()
    let upsSentBy = 0
    const keyDone = cursor.key('Control+a')
    // Every key is sent within the chord's own timing (well under the 4 x 300 ms the page takes to answer).
    await new Promise((r) => setTimeout(r, 600))
    upsSentBy = sent.filter((s) => s.startsWith('up:')).length
    await keyDone
    expect(sent.slice(0, 2)).toEqual(['down:Control', 'down:a'])
    expect(sent.slice(2).sort()).toEqual(['up:Control', 'up:a'])
    expect(upsSentBy).toBe(2)
    expect(performance.now() - start).toBeGreaterThan(1100)
  })
})
