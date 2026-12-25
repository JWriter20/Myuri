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
import { fieldHolds, repairOf } from './field-check.js'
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
  /**
   * The focused element's place and text (see {@link FieldReading}). With it, the typer checks and fixes only the field it began
   * typing in: once the focus is elsewhere (a code box that moves it to the next), it sends the rest of its keys and fixes nothing.
   */
  field?(): Promise<FieldReading | null>
}

/** Where the focus is (`key`, the same for the same element) and that element's text (null when it is no text field). */
export interface FieldReading {
  key: string
  text: string | null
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
  /** Checks before the fix's own strokes, by stroke. */
  checks?: Map<number, () => Promise<Fix | null>>
}

/** Code points of `text`. */
const points = (text: string) => Array.from(text)

/**
 * Times the typer looks over the field and fixes it at the end before it gives
 * up. A fix that deletes is looked at again before retyping: a mask's
 * Backspace may take its own separator or a digit with it.
 */
export const FIELD_REPAIRS_MAX = 4

/** What typing a text came to. */
export interface TypeResult {
  /**
   * The field was read after typing and holds exactly the text (as the page
   * formats it). False when it could not be read: see `reason`.
   */
  verified: boolean
  /** Why the field could not be read; absent when `verified`. */
  reason?: string
}

/** The field still differs from the text after {@link FIELD_REPAIRS_MAX} fixes (the page keeps changing it). */
export class TypingMismatch extends Error {
  constructor(public readonly fieldLength: number, public readonly textLength: number) {
    // Lengths only: the text may be a password.
    super(`myuri: the field holds ${fieldLength} characters that are not the ${textLength} typed, after ${FIELD_REPAIRS_MAX} fixes`)
    this.name = 'TypingMismatch'
  }
}

/** Why a text's field is not read: a Tab moves the focus on. */
function unreadable(text: string): string | null {
  return text.includes('\t') ? 'the text has a Tab, which moves the focus to another field' : null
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

  /**
   * Type text with human-like timing, errors, and corrections. With
   * `TyperInput.text`, the field is read before each correction and at the end,
   * and any difference from the text (a key the browser repeated, one that was
   * lost) is fixed with Backspace and retyping, as a person fixes a typo, so
   * the field holds exactly the text, as the page formats it.
   */
  public async type(text: string): Promise<TypeResult> {
    if (!text) return { verified: true }
    const { strokes, actions, downAt } = planTyping(text, this.mistakeMultiplier, this.rng, this.timing)
    const skip = unreadable(text)
    const readable = !!(this.input.field || this.input.text)
    // The field it begins in is the only one it reads or fixes: once the focus has left it, nothing more is read.
    let key: string | undefined
    let moved = false
    const read = async (): Promise<string | null> => {
      if (moved) return null
      if (!this.input.field) return (await this.input.text?.()) ?? null
      const now = await this.input.field()
      if (key === undefined) key = now?.key
      else if (now?.key !== key) moved = true
      return moved ? null : (now?.text ?? null)
    }
    const base = skip || !readable ? null : await read()
    // Before each key of a fix after its first, the focus is checked: none goes into another element.
    const guard = (n: number) => new Map(Array.from({ length: Math.max(0, n - 1) }, (_, i) => [i + 1, async () => {
      await read()
      return moved ? { strokes: [], end: n } : null
    }] as const))
    // What the field holds after each stroke, as the typist means it.
    const shown: string[] = []
    for (const s of strokes) shown.push(s.char === '' ? points(shown.at(-1) ?? '').slice(0, -1).join('') : (shown.at(-1) ?? '') + s.char)
    // Before a run of Backspaces, the field is checked against what it should hold: a difference is fixed in its place.
    const checks = new Map<number, () => Promise<Fix | null>>()
    if (base !== null) {
      strokes.forEach((s, i) => {
        if (s.char !== '' || (i > 0 && strokes[i - 1].char === '')) return
        let end = i
        while (end + 1 < strokes.length && strokes[end + 1].char === '') end++
        checks.set(i, async () => {
          const actual = await read()
          if (actual === null || fieldHolds(actual, base + (shown[i - 1] ?? ''))) return null
          const strokes = this.repairStrokes(actual, base + (shown[end] ?? ''))
          return { strokes, end, checks: guard(strokes.length) }
        })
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
    if (skip) return { verified: false, reason: skip }
    if (base === null) return { verified: false, reason: readable ? 'no text field has the focus that the page lets myuri read' : 'the input gives no way to read the field' }
    // At the end, as a person looks over the field: any difference is fixed.
    const wanted = base + text
    for (let round = 0; ; round++) {
      const actual = await read()
      if (moved) return { verified: false, reason: 'focus moved' }
      if (actual === null) return { verified: false, reason: 'the field lost the focus while it was typed in' }
      if (fieldHolds(actual, wanted)) return { verified: true }
      if (round === FIELD_REPAIRS_MAX) throw new TypingMismatch(points(actual).length, points(wanted).length)
      const { backspaces, retype } = repairOf(actual, wanted)
      const strokes = backspaces > 0 ? Array.from({ length: backspaces }, () => ({ key: 'Backspace' })) : points(retype).map(charToStroke)
      await this.play(this.timing.plan(strokes, charToStroke(points(text).at(-1)!)).actions, this.fixActions(), guard(strokes.length))
    }
  }

  /** Backspace back to the last character of the field that is right, then type the rest. */
  private repairStrokes(actual: string, wanted: string): Stroke[] {
    const { backspaces, retype } = repairOf(actual, wanted)
    return [...Array.from({ length: backspaces }, () => ({ key: 'Backspace' })), ...points(retype).map(charToStroke)]
  }

  /** The callbacks for a fix's keys: a Backspace as `onBackspace`, a retyped character as `onCharacter`. */
  private fixActions(): (a: KeyAction) => void {
    let last: number | undefined
    return (a) => {
      if (a.stroke === undefined || a.type === 'up') return
      const delayMs = last === undefined ? 0 : a.at - last
      last = a.at
      if (a.key === 'Backspace') this.onBackspaceCallback?.()
      else this.onCharacterCallback?.(a.key === 'Enter' ? '\n' : a.key === 'Tab' ? '\t' : a.key, delayMs)
    }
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
            await this.play(this.timing.plan(fix.strokes).actions, this.fixActions(), fix.checks)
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
    // A character no US key produces ('é', an emoji) is inserted as typing inserts it.
    if (modifiers.length === 0 && points(main).length === 1 && charToStroke(main).insert) {
      await this.play(this.timing.plan([charToStroke(main)]).actions)
      return
    }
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
