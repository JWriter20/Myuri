/**
 * Comparing a field with the text typed into it, as a person looks at what
 * they typed, and the keys that fix a difference.
 *
 * Spaces, punctuation and the signs a mask writes ('+', '$') may be the page's
 * own formatting; everything else (letters, digits, emoji, other symbols) is
 * what a person types. A field matches the intended text when it holds
 * it exactly, or when it holds what the page's formatting makes of it:
 *
 *  - a mask that adds separators ('5551234567' shown as '(555) 123-4567'): the
 *    field holds separators the text never types;
 *  - a field that drops them (a digits-only phone field given '555-123-4567'):
 *    the text types separators and the field holds none;
 *  - a field that shows its text in capitals.
 *
 * What is typed must always be the text's, in order: a page never
 * makes a typed character up or eats one, so any other difference (a key the
 * browser repeated, a key that was lost) is a typing error, and is fixed.
 */

/** Code points of `text`. */
const points = (text: string) => Array.from(text)

/** What a person types, as against what a page's formatting may write: spaces, punctuation, currency and math signs. */
const typed = (char: string) => !/[\p{P}\p{Z}\p{Sc}\p{Sm}]/u.test(char)

/** How the page formats the field: what may stand in it beside what the text types. */
interface Format {
  /** Separators the field holds that the text never types. */
  adds: Set<string>
  /** The field holds none of the two or more separators the text types. */
  drops: boolean
  /** The field shows its letters in capitals. */
  upper: boolean
}

function formatOf(actual: string[], wanted: string[]): Format {
  const typedSeparators = new Set(wanted.filter((c) => !typed(c)))
  const adds = new Set(actual.filter((c) => !typed(c) && !typedSeparators.has(c)))
  // One lost separator key is a typing error; a field without any of several is the page's.
  const drops = wanted.filter((c) => !typed(c)).length >= 2 && !actual.some((c) => !typed(c))
  // A field in capitals (a postcode, a plate). One in lower case is not told from a lost Shift, so it is fixed.
  const isLetter = (c: string) => c.toLowerCase() !== c.toUpperCase()
  const letters = actual.filter(isLetter)
  const upper = letters.length > 0 && letters.every((c) => c === c.toUpperCase()) && wanted.some((c) => isLetter(c) && c !== c.toUpperCase())
  return { adds, drops, upper }
}

/**
 * How much of `actual` is right: the field's code points up to the last one
 * that is the text's (`kept`), and how much of `wanted` they stand for (`done`).
 */
function align(actual: string[], wanted: string[]): { kept: number; done: number } {
  const format = formatOf(actual, wanted)
  const cased = (c: string) => (format.upper ? c.toUpperCase() : c)
  let i = 0
  let j = 0
  let kept = 0
  let done = 0
  while (i < actual.length || j < wanted.length) {
    if (i < actual.length && j < wanted.length && actual[i] === cased(wanted[j])) {
      i++
      j++
      kept = i
      done = j
    } else if (i < actual.length && !typed(actual[i]) && format.adds.size > 0) i++ // the page's separator
    else if (j < wanted.length && !typed(wanted[j]) && (format.drops || format.adds.size > 0)) j++ // one the page leaves out
    else break
  }
  // What is left after the last character is the page's own formatting.
  if (i === actual.length && j === wanted.length) return { kept: actual.length, done: wanted.length }
  return { kept, done }
}

/** Whether the field's `actual` text is `wanted`, as the page formats it. */
export function fieldHolds(actual: string, wanted: string): boolean {
  if (actual === wanted) return true
  const a = points(actual)
  const w = points(wanted)
  const { kept, done } = align(a, w)
  return kept === a.length && done === w.length
}

/**
 * The keys that turn the field's `actual` text into `wanted`: Backspace back
 * to the last character that is right, then the rest of `wanted`.
 */
export function repairOf(actual: string, wanted: string): { backspaces: number; retype: string } {
  const a = points(actual)
  const w = points(wanted)
  const { kept, done } = align(a, w)
  return { backspaces: a.length - kept, retype: w.slice(done).join('') }
}
