/**
 * Human-like typing.
 *
 * Two stages:
 *  1. `MarkovTyper` (from HumanTyping, https://github.com/Lax3n/HumanTyping)
 *     decides WHAT is pressed: the target text plus neighbor-key typos, swaps
 *     and backspace corrections.
 *  2. `KeystrokeTiming` decides WHEN: a keydown/keyup timeline fitted to
 *     recorded human typing and English bigram frequencies, with explicit
 *     Shift presses and natural key overlap (rollover).
 *
 * The timeline is played on one absolute clock: each action fires at
 * `start + at`, so driver round-trips are absorbed instead of being added to
 * every gap. Keys are sent on that clock, not once the page has handled the
 * last: a busy page that held up a keyup would keep the key down long enough
 * for the browser to repeat it ("Apt 3BBBBBBBBBB"). Text is sent after the
 * keys before it.
 *
 * A host that stalls between a keydown and its keyup (a blocked event loop)
 * still holds the key past the browser's repeat delay. With `TyperInput.text`,
 * the typer reads the field before each correction and at the end, as a person
 * looks at what they typed: a correction deletes back to what the field really
 * holds, and a key the browser repeated is deleted and the rest retyped, so the
 * field holds exactly the text. This module knows nothing about pages,
 * elements or the host OS.
 *
 * Driving a browser that paces keys itself (e.g. Camoufox's humanize keyboard
 * channel) would add a second set of delays: run that channel raw.
 */

import { MarkovTyper } from './markov.js'
import type { TypingEvent } from './markov.js'
import { DEFAULT_WPM, WPM_STD } from './config.js'
import { KeystrokeTiming, charToStroke, needsShift, type KeyAction, type Pauses, type Stroke } from './timing.js'
import { gaussian, defaultRng } from '../rng.js'
import type { Rng } from '../rng.js'

/**
 * Minimal keyboard-input surface the typer depends on. A browser driver, a
 * test double, or any other keystroke sink can implement this.
 */
export interface TyperInput {
  /** Press a key down without releasing it ('a', 'A', 'Shift', 'Enter', ...). */
  down(key: string): Promise<void>
  /** Release a key pressed with `down`. */
  up(key: string): Promise<void>
  /**
   * Insert text no US-layout key produces (emoji, 'é'). Without it such code
   * points are sent through `down`/`up`.
   */
  insertText?(text: string): Promise<void>
  /**
   * The focused field's text, or null when no text field has the focus. With
   * it, corrections work from what the field holds (see the module doc).
   */
  text?(): Promise<string | null>
}

/** Time source for playing the timeline. Inject a virtual one in tests. */
export interface TypingClock {
  /** Monotonic milliseconds. */
  now(): number
  sleep(ms: number): Promise<void>
}

export const realClock: TypingClock = {
  now: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

export interface HumanTyperOptions {
  wpm?: number
  mistakeMultiplier?: number
  /** See `settings.typing.pauses`. */
  pauses?: Pauses
  /** Called at each character's keydown with the gap since the previous keydown. */
  onCharacter?: (char: string, delayMs: number) => void
  onMistake?: (info: { typedChar: string }) => void
  onBackspace?: () => void
  rng?: Rng
  clock?: TypingClock
}

/** What each planned stroke means, for callbacks. */
interface StrokeInfo {
  stroke: Stroke
  char: string // '' for Backspace
  event: TypingEvent
  /** Fire onMistake at this stroke's keydown (last char of an error/swap). */
  mistake: boolean
}

function flatten(history: TypingEvent[]): StrokeInfo[] {
  const out: StrokeInfo[] = []
  for (const event of history) {
    if (event.kind === 'backspace') {
      out.push({ stroke: { key: 'Backspace' }, char: '', event, mistake: false })
      continue
    }
    const chars = Array.from(event.chars)
    chars.forEach((char, i) => {
      out.push({
        stroke: charToStroke(char),
        char,
        event,
        mistake: (event.kind === 'error' || event.kind === 'swap') && i === chars.length - 1,
      })
    })
  }
  return out
}

/** A session's typing speed, drawn around `wpm`. */
export function drawSessionWpm(rng: Rng, wpm: number): number {
  return Math.max(10, gaussian(rng, wpm, WPM_STD))
}

/** What typing `text` presses (typos and corrections included) and when. */
export function planTyping(text: string, mistakeMultiplier: number, rng: Rng, timing: KeystrokeTiming) {
  const { history } = new MarkovTyper(text, mistakeMultiplier, rng).run()
  const strokes = flatten(history)
  return { strokes, ...timing.plan(strokes.map((s) => s.stroke)) }
}

/** Strokes that stand for the planned ones up to `end`. */
interface Fix {
  strokes: Stroke[]
  end: number
}

/** Code points of `text`. */
const points = (text: string) => Array.from(text)

/** Length, in code points, of the common start of `a` and `b`. */
function commonStart(a: string[], b: string[]): number {
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  return i
}

/**
 * Whether `actual` is `expected` with some characters repeated in place, as a
 * browser repeats a key held past its repeat delay. Anything else (a mask that
 * formats the text, an autocompletion) is the page's, and is left alone.
 */
export function repeatedKeys(expected: string, actual: string): boolean {
  const e = points(expected)
  const a = points(actual)
  if (a.length <= e.length) return false
  let i = 0
  for (const char of a) {
    if (i < e.length && char === e[i]) i++
    else if (i === 0 || char !== e[i - 1]) return false
  }
  return i === e.length
}

/** The strokes that turn the field's `actual` text into `wanted`: delete back to what they share, type the rest. */
function fixStrokes(actual: string, wanted: string): Stroke[] {
  const a = points(actual)
  const w = points(wanted)
  const keep = commonStart(a, w)
  return [...Array.from({ length: a.length - keep }, () => ({ key: 'Backspace' })), ...w.slice(keep).map(charToStroke)]
}

export class HumanTyper {
  private input: TyperInput
  private wpm: number
  private mistakeMultiplier: number
  private onCharacterCallback?: (char: string, delayMs: number) => void
  private onMistakeCallback?: (info: { typedChar: string }) => void
  private onBackspaceCallback?: () => void
  private rng: Rng
  private clock: TypingClock
  // Per-session typing speed, sampled ONCE at construction so every field this
  // typer fills shares one natural speed.
  private sessionWpm: number
  private timing: KeystrokeTiming

  constructor(input: TyperInput, options?: HumanTyperOptions) {
    this.input = input
    this.wpm = options?.wpm ?? DEFAULT_WPM
    this.mistakeMultiplier = options?.mistakeMultiplier ?? 1.0
    this.onCharacterCallback = options?.onCharacter
    this.onMistakeCallback = options?.onMistake
    this.onBackspaceCallback = options?.onBackspace
    this.rng = options?.rng ?? defaultRng
    this.clock = options?.clock ?? realClock
    this.sessionWpm = drawSessionWpm(this.rng, this.wpm)
    this.timing = new KeystrokeTiming(this.sessionWpm, this.rng, options?.pauses)
  }

  /** Type text with human-like timing, errors, and corrections. */
  public async type(text: string): Promise<void> {
    if (!text) return
    const { strokes, actions, downAt } = planTyping(text, this.mistakeMultiplier, this.rng, this.timing)
    const base = (this.input.text ? await this.input.text() : null) ?? null
    // What the field holds after each stroke, as the typist means it.
    const shown: string[] = []
    for (const s of strokes) shown.push(s.char === '' ? points(shown.at(-1) ?? '').slice(0, -1).join('') : (shown.at(-1) ?? '') + s.char)
    // Before a run of Backspaces, the strokes it deletes are checked against the field: the run deletes what is there.
    const checks = new Map<number, () => Promise<Fix | null>>()
    if (base !== null) {
      strokes.forEach((s, i) => {
        if (s.char !== '' || (i > 0 && strokes[i - 1].char === '')) return
        let end = i
        while (end + 1 < strokes.length && strokes[end + 1].char === '') end++
        checks.set(i, () => this.fix(base + (shown[i - 1] ?? ''), base + (shown[end] ?? ''), end))
      })
    }
    await this.play(
      actions,
      (a) => {
        if (a.stroke === undefined || a.type === 'up') return
        const info = strokes[a.stroke]
        const delayMs = a.stroke > 0 ? downAt[a.stroke] - downAt[a.stroke - 1] : 0
        if (info.char === '') {
          this.onBackspaceCallback?.()
          return
        }
        this.onCharacterCallback?.(info.char, delayMs)
        if (info.mistake) this.onMistakeCallback?.({ typedChar: info.event.chars })
      },
      checks,
    )
    if (base === null) return
    // At the end, as a person looks over the field: a key the browser repeated is deleted.
    const done = await this.fix(base + text, base + text, -1)
    if (done) await this.play(this.timing.plan(done.strokes).actions, this.onFixAction)
  }

  private onFixAction = (a: KeyAction) => {
    if (a.type === 'down' && a.key === 'Backspace') this.onBackspaceCallback?.()
  }

  /**
   * The strokes that leave the field holding `wanted`, when it holds what
   * `expected` is with keys the browser repeated; null when it holds `expected`
   * or text the page changed. `end` is the last stroke they stand for.
   */
  private async fix(expected: string, wanted: string, end: number): Promise<Fix | null> {
    const actual = await this.input.text!()
    if (actual == null || actual === expected || !repeatedKeys(expected, actual)) return null
    return { strokes: fixStrokes(actual, wanted), end }
  }

  /**
   * Play a timeline on the absolute clock. Keys are sent without waiting for
   * the page to handle the last; text, the field's reading and the end wait
   * for them. `checks`, by stroke, run before its keydown once the keys before
   * it are handled; one may give the strokes to play in place of it up to their
   * `end` stroke. If the input throws,
   * every key still held is released before the error propagates.
   */
  private async play(
    actions: KeyAction[],
    onAction?: (a: KeyAction) => void,
    checks?: Map<number, () => Promise<Fix | null>>,
  ): Promise<void> {
    let start = this.clock.now()
    const held = new Set<string>()
    let sent: Promise<unknown>[] = []
    let failure = null as { error: unknown } | null
    const send = (p: Promise<void>, key?: string) => {
      sent.push(
        p.catch((error) => {
          if (key !== undefined) held.delete(key)
          failure ??= { error }
        }),
      )
    }
    const failed = () => {
      if (failure) throw failure.error
    }
    const handled = async () => {
      const keys = sent
      sent = []
      await Promise.all(keys)
      failed()
    }
    let skipTo = -1
    try {
      for (const a of actions) {
        failed()
        if (a.stroke !== undefined && a.stroke <= skipTo) continue
        const check = a.type === 'down' && a.stroke !== undefined ? checks?.get(a.stroke) : undefined
        if (check) {
          checks!.delete(a.stroke!)
          // At the time the stroke is due: the reading is part of the pause before it.
          const due = start + a.at - this.clock.now()
          if (due > 0) await this.clock.sleep(due)
          const from = this.clock.now()
          await handled()
          const fix = await check()
          if (fix) {
            // Keys still down go up first; the fix stands for the strokes up to its end.
            for (const key of held) send(this.input.up(key))
            held.clear()
            await handled()
            await this.play(this.timing.plan(fix.strokes).actions, this.onFixAction)
            skipTo = fix.end
            const last = Math.max(...actions.filter((b) => b.stroke !== undefined && b.stroke <= skipTo).map((b) => b.at))
            start = this.clock.now() - last
            continue
          }
          // The reading took the time it took; the strokes after keep their gaps.
          start += this.clock.now() - from
        }
        const wait = start + a.at - this.clock.now()
        if (wait > 0) await this.clock.sleep(wait)
        failed()
        if (a.type === 'down') {
          held.add(a.key)
          send(this.input.down(a.key), a.key)
        } else if (a.type === 'up') {
          if (!held.has(a.key)) continue
          held.delete(a.key)
          send(this.input.up(a.key))
        } else {
          await handled()
          if (this.input.insertText) await this.input.insertText(a.key)
          else {
            await this.input.down(a.key)
            await this.input.up(a.key)
          }
        }
        onAction?.(a)
      }
      await handled()
    } finally {
      await Promise.all(sent)
      for (const key of held) await this.input.up(key).catch(() => {})
    }
  }

  /**
   * Press a key or chord in Playwright's notation ('Enter', 'Control+a'), on
   * the typing clock: its keyup is not held back by the page handling its
   * keydown. A key that needs Shift gets it.
   */
  public async press(key: string): Promise<void> {
    const parts = key.split('+')
    // A trailing '+' is the '+' key ('Control++').
    const main = key.endsWith('+') ? '+' : parts.pop()!
    const modifiers = key.endsWith('+') ? parts.slice(0, -2) : parts
    if (needsShift(main) && !modifiers.includes('Shift')) modifiers.push('Shift')
    await this.play(this.timing.planChord(modifiers, main))
  }

  /**
   * Delete text. With a `selectAllModifier` (e.g. 'Control' or 'Meta' — the
   * caller decides, no platform sniffing here) we hold it, press 'a', release,
   * then press Backspace once. Otherwise we press Backspace `count` times.
   */
  public async deleteAll(options: { count: number; selectAllModifier?: string }): Promise<void> {
    const { count, selectAllModifier } = options
    if (selectAllModifier) {
      await this.play(this.timing.planSelectAllDelete(selectAllModifier))
      return
    }
    if (count <= 0) return
    const strokes: Stroke[] = Array.from({ length: count }, () => ({ key: 'Backspace' }))
    await this.play(this.timing.plan(strokes).actions)
  }

  /**
   * Update the typing speed (words per minute). Re-rolls the per-session speed
   * around the new target.
   */
  public setWpm(wpm: number): void {
    this.wpm = wpm
    this.sessionWpm = drawSessionWpm(this.rng, this.wpm)
    this.timing.setWpm(this.sessionWpm)
  }

  /** Get current WPM setting. */
  public getWpm(): number {
    return this.wpm
  }

  /** Update the mistake multiplier (0 = no mistakes, 1 = default, >1 = more). */
  public setMistakeMultiplier(mult: number): void {
    this.mistakeMultiplier = mult
  }

  /** Get current mistake multiplier. */
  public getMistakeMultiplier(): number {
    return this.mistakeMultiplier
  }
}
