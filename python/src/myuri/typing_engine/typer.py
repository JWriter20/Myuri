"""Human-like typing.

Python mirror of ``js/src/typing/typer.ts``. Two stages:

1. ``MarkovTyper`` (from HumanTyping, https://github.com/Lax3n/HumanTyping)
   decides WHAT is pressed: the target text plus neighbor-key typos, swaps
   and backspace corrections.
2. ``KeystrokeTiming`` decides WHEN: a keydown/keyup timeline fitted to
   recorded human typing and English bigram frequencies, with explicit Shift
   presses and natural key overlap (rollover).

The timeline is played on one absolute clock: each action fires at
``start + at``, so driver round-trips are absorbed instead of being added to
every gap. Keys are sent on that clock, not once the page has handled the
last: a busy page that held up a keyup would keep the key down long enough
for the browser to repeat it ("Apt 3BBBBBBBBBB"). Text is sent after the keys
before it.

A host that stalls between a keydown and its keyup (a blocked event loop)
still holds the key past the browser's repeat delay. With ``TyperInput.text``,
the typer reads the field before each correction and at the end, as a person
looks at what they typed: a correction deletes back to what the field really
holds, and a key the browser repeated is deleted and the rest retyped, so the
field holds exactly the text. This module knows nothing about pages, elements
or the host OS.

Driving a browser that paces keys itself (e.g. Camoufox's humanize keyboard
channel) would add a second set of delays: run that channel raw.
"""

from __future__ import annotations

import asyncio
import random
import time
from dataclasses import dataclass
from typing import Awaitable, Callable, Dict, List, Optional, Protocol, Set, Tuple

from ..rng import gaussian
from ..settings import TypingPauses
from .config import DEFAULT_WPM, WPM_STD
from .markov import MarkovTyper, TypingEvent
from .field_check import field_holds, repair_of
from .timing import KeyAction, KeystrokeTiming, Stroke, char_to_stroke, needs_shift

Rng = Callable[[], float]


class TyperInput(Protocol):
    """Minimal keyboard-input surface the typer depends on.

    ``down``/``up`` take a key name ('a', 'A', 'Shift', 'Enter', ...). An
    optional ``insert_text(text)`` inserts code points no US-layout key
    produces (emoji, 'é'); without it they are sent through ``down``/``up``.
    An optional ``text()`` gives the focused field's text, or None when no
    text field has the focus; with it, corrections work from what the field
    holds (see the module doc). An optional ``field()`` gives the focused
    element's place and text (:class:`FieldReading`); with it, the typer checks
    and fixes only the field it began typing in: once the focus is elsewhere
    (a code box that moves it to the next), it sends the rest of its keys and
    fixes nothing.
    """

    async def down(self, key: str) -> None: ...

    async def up(self, key: str) -> None: ...


class TypingClock(Protocol):
    """Time source for playing the timeline. Inject a virtual one in tests."""

    def now(self) -> float:
        """Monotonic milliseconds."""
        ...

    async def sleep(self, ms: float) -> None: ...


class _RealClock:
    def now(self) -> float:
        return time.monotonic() * 1000.0

    async def sleep(self, ms: float) -> None:
        await asyncio.sleep(ms / 1000.0)


real_clock: TypingClock = _RealClock()


def char_to_key(char: str) -> str:
    """Map a typed code point to its key name ('\\n' -> 'Enter', '\\t' -> 'Tab')."""
    return char_to_stroke(char).key


@dataclass
class _StrokeInfo:
    stroke: Stroke
    char: str  # '' for Backspace
    event: TypingEvent
    mistake: bool  # fire on_mistake at this keydown (last char of an error/swap)


def _flatten(history: List[TypingEvent]) -> List[_StrokeInfo]:
    out: List[_StrokeInfo] = []
    for event in history:
        if event.kind == "backspace":
            out.append(_StrokeInfo(Stroke("Backspace"), "", event, False))
            continue
        chars = list(event.chars)
        for i, char in enumerate(chars):
            out.append(
                _StrokeInfo(
                    char_to_stroke(char),
                    char,
                    event,
                    event.kind in ("error", "swap") and i == len(chars) - 1,
                )
            )
    return out


def draw_session_wpm(rng: Rng, wpm: float) -> float:
    """A session's typing speed, drawn around ``wpm``."""
    return max(10.0, gaussian(rng, wpm, WPM_STD))


def plan_typing(
    text: str, mistake_multiplier: float, rng: Rng, timing: KeystrokeTiming
) -> Tuple[List[_StrokeInfo], List[KeyAction], List[float]]:
    """What typing ``text`` presses (typos and corrections included) and when."""
    strokes = _flatten(MarkovTyper(text, mistake_multiplier, rng).run().history)
    actions, down_at = timing.plan([s.stroke for s in strokes])
    return strokes, actions, down_at


@dataclass
class FieldReading:
    """Where the focus is (``key``, the same for the same element) and that element's text (None when it is no text field)."""

    key: str
    text: Optional[str]


@dataclass
class _Fix:
    """Strokes that stand for the planned ones up to ``end``."""

    strokes: List[Stroke]
    end: int
    # Checks before the fix's own strokes, by stroke.
    checks: Optional[Dict[int, Callable[[], Awaitable[Optional["_Fix"]]]]] = None


FIELD_REPAIRS_MAX = 4
"""Times the typer looks over the field and fixes it at the end before it gives up.

A fix that deletes is looked at again before retyping: a mask's Backspace may
take its own separator or a digit with it."""


@dataclass
class TypeResult:
    """What typing a text came to.

    ``verified``: the field was read after typing and holds exactly the text
    (as the page formats it). False when it could not be read: see ``reason``.
    """

    verified: bool
    reason: Optional[str] = None


class TypingMismatch(Exception):
    """The field still differs from the text after FIELD_REPAIRS_MAX fixes (the page keeps changing it)."""

    def __init__(self, field_length: int, text_length: int) -> None:
        # Lengths only: the text may be a password.
        super().__init__(
            f"myuri: the field holds {field_length} characters that are not the {text_length} typed, "
            f"after {FIELD_REPAIRS_MAX} fixes"
        )
        self.field_length = field_length
        self.text_length = text_length


def _unreadable(text: str) -> Optional[str]:
    """Why a text's field is not read: a Tab moves the focus on."""
    return "the text has a Tab, which moves the focus to another field" if "\t" in text else None


def _repair_strokes(actual: str, wanted: str) -> List[Stroke]:
    backspaces, retype = repair_of(actual, wanted)
    return [Stroke("Backspace") for _ in range(backspaces)] + [char_to_stroke(c) for c in retype]


class HumanTyper:
    def __init__(
        self,
        input: TyperInput,
        *,
        wpm: float = DEFAULT_WPM,
        mistake_multiplier: float = 1.0,
        pauses: Optional[TypingPauses] = None,
        rng: Optional[Rng] = None,
        on_character: Optional[Callable[[str, float], None]] = None,
        on_mistake: Optional[Callable[[str], None]] = None,
        on_backspace: Optional[Callable[[], None]] = None,
        clock: Optional[TypingClock] = None,
    ) -> None:
        self._input = input
        self._wpm = wpm
        self._mistake_multiplier = mistake_multiplier
        self._on_character = on_character
        self._on_mistake = on_mistake
        self._on_backspace = on_backspace
        self._rng: Rng = rng if rng is not None else random.random
        self._clock: TypingClock = clock if clock is not None else real_clock
        # Per-session typing speed, sampled ONCE so every field this typer
        # fills shares one natural speed.
        self._session_wpm = draw_session_wpm(self._rng, self._wpm)
        self._timing = KeystrokeTiming(self._session_wpm, self._rng, pauses)

    async def type(self, text: str) -> TypeResult:
        """Type text with human-like timing, errors, and corrections.

        With ``TyperInput.text``, the field is read before each correction and
        at the end, and any difference from the text (a key the browser
        repeated, one that was lost) is fixed with Backspace and retyping, as a
        person fixes a typo, so the field holds exactly the text, as the page
        formats it.
        """
        if not text:
            return TypeResult(True)
        strokes, actions, down_at = plan_typing(text, self._mistake_multiplier, self._rng, self._timing)
        text_of = getattr(self._input, "text", None)
        field_of = getattr(self._input, "field", None)
        readable = field_of is not None or text_of is not None
        skip = _unreadable(text)
        # The field it begins in is the only one it reads or fixes: once the focus has left it, nothing more is read.
        state: Dict[str, Optional[str]] = {}
        moved: List[bool] = [False]

        async def read() -> Optional[str]:
            if moved[0]:
                return None
            if field_of is None:
                return await text_of()  # type: ignore[misc]
            now = await field_of()
            key = now.key if now is not None else None
            if "key" not in state:
                state["key"] = key
            elif key != state["key"]:
                moved[0] = True
                return None
            return now.text if now is not None else None

        base = await read() if readable and not skip else None

        def guard(n: int) -> Dict[int, Callable[[], Awaitable[Optional[_Fix]]]]:
            """Before each key of a fix after its first, the focus is checked: none goes into another element."""

            async def check() -> Optional[_Fix]:
                await read()
                return _Fix([], n) if moved[0] else None

            return {i: check for i in range(1, n)}
        # What the field holds after each stroke, as the typist means it.
        shown: List[str] = []
        for st in strokes:
            prev = shown[-1] if shown else ""
            shown.append(prev[:-1] if st.char == "" else prev + st.char)
        # Before a run of Backspaces, the field is checked against what it should hold: a difference is fixed in its place.
        checks: Dict[int, Callable[[], Awaitable[Optional[_Fix]]]] = {}
        if base is not None:
            for i, st in enumerate(strokes):
                if st.char != "" or (i > 0 and strokes[i - 1].char == ""):
                    continue
                end = i
                while end + 1 < len(strokes) and strokes[end + 1].char == "":
                    end += 1

                async def check(i: int = i, end: int = end, base: str = base) -> Optional[_Fix]:
                    actual = await read()
                    if actual is None or field_holds(actual, base + (shown[i - 1] if i else "")):
                        return None
                    fix = _repair_strokes(actual, base + shown[end])
                    return _Fix(fix, end, guard(len(fix)))

                checks[i] = check

        def on_action(a: KeyAction) -> None:
            if a.stroke is None or a.type == "up":
                return
            info = strokes[a.stroke]
            delay_ms = down_at[a.stroke] - down_at[a.stroke - 1] if a.stroke > 0 else 0.0
            if info.char == "":
                if self._on_backspace is not None:
                    self._on_backspace()
                return
            if self._on_character is not None:
                self._on_character(info.char, delay_ms)
            if info.mistake and self._on_mistake is not None:
                self._on_mistake(info.event.chars)

        await self._play(actions, on_action, checks)
        if skip:
            return TypeResult(False, skip)
        if base is None:
            return TypeResult(
                False,
                "no text field has the focus that the page lets myuri read"
                if readable
                else "the input gives no way to read the field",
            )
        # At the end, as a person looks over the field: any difference is fixed.
        wanted = base + text
        last = char_to_stroke(text[-1])
        for round_ in range(FIELD_REPAIRS_MAX + 1):
            actual = await read()
            if moved[0]:
                return TypeResult(False, "focus moved")
            if actual is None:
                return TypeResult(False, "the field lost the focus while it was typed in")
            if field_holds(actual, wanted):
                return TypeResult(True)
            if round_ == FIELD_REPAIRS_MAX:
                raise TypingMismatch(len(actual), len(wanted))
            backspaces, retype = repair_of(actual, wanted)
            fix = [Stroke("Backspace") for _ in range(backspaces)] if backspaces else [char_to_stroke(c) for c in retype]
            await self._play(self._timing.plan(fix, last)[0], self._fix_actions(), guard(len(fix)))
        raise AssertionError("unreachable")

    def _fix_actions(self) -> Callable[[KeyAction], None]:
        """The callbacks for a fix's keys: a Backspace as ``on_backspace``, a
        retyped character as ``on_character``."""
        last: List[float] = []

        def on_action(a: KeyAction) -> None:
            if a.stroke is None or a.type == "up":
                return
            delay_ms = a.at - last[0] if last else 0.0
            last[:] = [a.at]
            if a.key == "Backspace":
                if self._on_backspace is not None:
                    self._on_backspace()
            elif self._on_character is not None:
                self._on_character({"Enter": "\n", "Tab": "\t"}.get(a.key, a.key), delay_ms)

        return on_action

    async def _play(
        self,
        actions: List[KeyAction],
        on_action: Optional[Callable[[KeyAction], None]] = None,
        checks: Optional[Dict[int, Callable[[], Awaitable[Optional[_Fix]]]]] = None,
    ) -> None:
        """Play a timeline on the absolute clock.

        Keys are sent without waiting for the page to handle the last; text,
        the field's reading and the end wait for them. ``checks``, by stroke,
        run before its keydown once the keys before it are handled; one may
        give the strokes to play in place of it up to their ``end`` stroke. If
        the input throws, every key still held is released before the error
        propagates.
        """
        start = self._clock.now()
        held: Set[str] = set()
        sent: List[Tuple["asyncio.Future[None]", Optional[str]]] = []
        failure: List[BaseException] = []
        insert_text = getattr(self._input, "insert_text", None)

        async def send(coro: Awaitable[None], key: Optional[str] = None) -> None:
            sent.append((asyncio.ensure_future(coro), key))
            # Let the send start now, in order; its answer is not waited for.
            await asyncio.sleep(0)

        def failed() -> None:
            for task, key in sent:
                if task.done() and not task.cancelled() and task.exception() is not None:
                    if key is not None:
                        held.discard(key)
                    if not failure:
                        failure.append(task.exception())  # type: ignore[arg-type]
            if failure:
                raise failure[0]

        async def handled() -> None:
            await asyncio.gather(*(task for task, _ in sent), return_exceptions=True)
            failed()
            sent.clear()

        skip_to = -1
        try:
            for a in actions:
                failed()
                if a.stroke is not None and a.stroke <= skip_to:
                    continue
                check = checks.pop(a.stroke, None) if checks and a.type == "down" and a.stroke is not None else None
                if check is not None:
                    # At the time the stroke is due: the reading is part of the pause before it.
                    due = start + a.at - self._clock.now()
                    if due > 0:
                        await self._clock.sleep(due)
                    began = self._clock.now()
                    await handled()
                    fix = await check()
                    if fix is not None:
                        # Keys still down go up first; the fix stands for the strokes up to its end.
                        for key in list(held):
                            await send(self._input.up(key))
                        held.clear()
                        await handled()
                        await self._play(self._timing.plan(fix.strokes)[0], self._fix_actions(), fix.checks)
                        skip_to = fix.end
                        last = max(b.at for b in actions if b.stroke is not None and b.stroke <= skip_to)
                        start = self._clock.now() - last
                        continue
                    # The reading took the time it took; the strokes after keep their gaps.
                    start += self._clock.now() - began
                wait = start + a.at - self._clock.now()
                if wait > 0:
                    await self._clock.sleep(wait)
                failed()
                if a.type == "down":
                    held.add(a.key)
                    await send(self._input.down(a.key), a.key)
                elif a.type == "up":
                    if a.key not in held:
                        continue
                    held.discard(a.key)
                    await send(self._input.up(a.key))
                else:
                    await handled()
                    if insert_text is not None:
                        await insert_text(a.key)
                    else:
                        await self._input.down(a.key)
                        await self._input.up(a.key)
                if on_action is not None:
                    on_action(a)
            await handled()
        finally:
            await asyncio.gather(*(task for task, _ in sent), return_exceptions=True)
            for task, key in sent:
                if key is not None and task.done() and not task.cancelled() and task.exception() is not None:
                    held.discard(key)
            for key in list(held):
                try:
                    await self._input.up(key)
                except Exception:
                    pass

    async def press(self, key: str) -> None:
        """Press a key or chord in Playwright's notation ('Enter', 'Control+a').

        On the typing clock: its keyup is not held back by the page handling
        its keydown. A key that needs Shift gets it.
        """
        parts = key.split("+")
        # A trailing '+' is the '+' key ('Control++').
        main = "+" if key.endswith("+") else parts.pop()
        modifiers = parts[:-2] if key.endswith("+") else parts
        # A character no US key produces ('é', an emoji) is inserted as typing inserts it.
        if not modifiers and len(main) == 1 and char_to_stroke(main).insert:
            await self._play(self._timing.plan([char_to_stroke(main)])[0])
            return
        if needs_shift(main) and "Shift" not in modifiers:
            modifiers.append("Shift")
        await self._play(self._timing.plan_chord(modifiers, main))

    async def delete_all(self, count: int, select_all_modifier: Optional[str] = None) -> None:
        """Delete text.

        With a ``select_all_modifier`` (e.g. 'Control' or 'Meta' — the caller
        decides, no platform sniffing here) we hold it, press 'a', release,
        then press Backspace once. Otherwise we press Backspace ``count`` times.
        """
        if select_all_modifier:
            await self._play(self._timing.plan_select_all_delete(select_all_modifier))
            return
        if count <= 0:
            return
        actions, _ = self._timing.plan([Stroke("Backspace") for _ in range(count)])
        await self._play(actions)

    def set_wpm(self, wpm: float) -> None:
        """Update the typing speed; re-rolls the per-session speed around it."""
        self._wpm = wpm
        self._session_wpm = draw_session_wpm(self._rng, self._wpm)
        self._timing.set_wpm(self._session_wpm)

    def get_wpm(self) -> float:
        return self._wpm

    def set_mistake_multiplier(self, mult: float) -> None:
        """Update the mistake multiplier (0 = no mistakes, 1 = default, >1 = more)."""
        self._mistake_multiplier = mult

    def get_mistake_multiplier(self) -> float:
        return self._mistake_multiplier
