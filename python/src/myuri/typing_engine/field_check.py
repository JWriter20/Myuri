"""Comparing a field with the text typed into it, and the keys that fix a difference.

Python mirror of ``js/src/typing/field-check.ts``. Spaces, punctuation and the
signs a mask writes ('+', '$') may be the page's own formatting; everything else
(letters, digits, emoji, other symbols) is what a person types. A field
matches the intended text when it holds it exactly, or when it holds what the
page's formatting makes of it:

- a mask that adds separators ('5551234567' shown as '(555) 123-4567'): the
  field holds separators the text never types;
- a field that drops them (a digits-only phone field given '555-123-4567'): the
  text types two or more separators and the field holds none;
- a field that shows its text in capitals.

What is typed must always be the text's, in order: a page never makes a typed
character up or eats one, so any other difference (a key the browser
repeated, a key that was lost) is a typing error, and is fixed.
"""

from __future__ import annotations

import unicodedata
from dataclasses import dataclass
from typing import Tuple


def _typed(char: str) -> bool:
    """What a person types, as against what a page's formatting may write:
    spaces, punctuation, currency and math signs (``P*``, ``Z*``, ``Sc``, ``Sm``)."""
    category = unicodedata.category(char)
    return not (category[0] in ("P", "Z") or category in ("Sc", "Sm"))


def _is_letter(char: str) -> bool:
    return char.lower() != char.upper()


@dataclass
class _Format:
    adds: frozenset
    drops: bool
    upper: bool


def _format_of(actual: str, wanted: str) -> _Format:
    typed_separators = {c for c in wanted if not _typed(c)}
    adds = frozenset(c for c in actual if not _typed(c) and c not in typed_separators)
    # One lost separator key is a typing error; a field without any of several is the page's.
    drops = sum(not _typed(c) for c in wanted) >= 2 and not any(not _typed(c) for c in actual)
    # A field in capitals (a postcode, a plate). One in lower case is not told from a lost Shift, so it is fixed.
    letters = [c for c in actual if _is_letter(c)]
    upper = bool(letters) and all(c == c.upper() for c in letters) and any(_is_letter(c) and c != c.upper() for c in wanted)
    return _Format(adds, drops, upper)


def _align(actual: str, wanted: str) -> Tuple[int, int]:
    """The field's characters up to the last one that is the text's, and how much of the text they stand for."""
    fmt = _format_of(actual, wanted)

    def cased(c: str) -> str:
        return c.upper() if fmt.upper else c

    i = j = kept = done = 0
    while i < len(actual) or j < len(wanted):
        if i < len(actual) and j < len(wanted) and actual[i] == cased(wanted[j]):
            i += 1
            j += 1
            kept, done = i, j
        elif i < len(actual) and not _typed(actual[i]) and fmt.adds:
            i += 1  # the page's separator
        elif j < len(wanted) and not _typed(wanted[j]) and (fmt.drops or fmt.adds):
            j += 1  # one the page leaves out
        else:
            break
    # What is left after the last character is the page's own formatting.
    if i == len(actual) and j == len(wanted):
        return len(actual), len(wanted)
    return kept, done


def field_holds(actual: str, wanted: str) -> bool:
    """Whether the field's ``actual`` text is ``wanted``, as the page formats it."""
    if actual == wanted:
        return True
    kept, done = _align(actual, wanted)
    return kept == len(actual) and done == len(wanted)


def repair_of(actual: str, wanted: str) -> Tuple[int, str]:
    """``(backspaces, retype)``: Backspace back to the last right character, then type the rest of ``wanted``."""
    kept, done = _align(actual, wanted)
    return len(actual) - kept, wanted[done:]
