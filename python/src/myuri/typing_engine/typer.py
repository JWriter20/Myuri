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
from .timing import KeyAction, KeystrokeTiming, Stroke, char_to_stroke, needs_shift

Rng = Callable[[], float]


class TyperInput(Protocol):
    """Minimal keyboard-input surface the typer depends on.

    ``down``/``up`` take a key name ('a', 'A', 'Shift', 'Enter', ...). An
    optional ``insert_text(text)`` inserts code points no US-layout key
    produces (emoji, 'é'); without it they are sent through ``down``/``up``.
    An optional ``text()`` gives the focused field's text, or None when no
    text field has the focus; with it, corrections work from what the field
    holds (see the module doc).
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
class _Fix:
    """Strokes that stand for the planned ones up to ``end``."""

    strokes: List[Stroke]
    end: int


def _common_start(a: str, b: str) -> int:
    i = 0
    while i < len(a) and i < len(b) and a[i] == b[i]:
        i += 1
    return i


def repeated_keys(expected: str, actual: str) -> bool:
    """Whether ``actual`` is ``expected`` with some characters repeated in place.

    As a browser repeats a key held past its repeat delay. Anything else (a mask
    that formats the text, an autocompletion) is the page's, and is left alone.
    """
    if len(actual) <= len(expected):
        return False
    i = 0
    for char in actual:
        if i < len(expected) and char == expected[i]:
            i += 1
        elif i == 0 or char != expected[i - 1]:
            return False
    return i == len(expected)


def _fix_strokes(actual: str, wanted: str) -> List[Stroke]:
    """The strokes that turn the field's ``actual`` text into ``wanted``."""
    keep = _common_start(actual, wanted)
    return [Stroke("Backspace") for _ in range(len(actual) - keep)] + [char_to_stroke(c) for c in wanted[keep:]]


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

    async def type(self, text: str) -> None:
        """Type text with human-like timing, errors, and corrections."""
        if not text:
            return
        strokes, actions, down_at = plan_typing(text, self._mistake_multiplier, self._rng, self._timing)
        read = getattr(self._input, "text", None)
        base = await read() if read is not None else None
        # What the field holds after each stroke, as the typist means it.
        shown: List[str] = []
        for st in strokes:
            prev = shown[-1] if shown else ""
            shown.append(prev[:-1] if st.char == "" else prev + st.char)
        # Before a run of Backspaces, the strokes it deletes are checked against the field: the run deletes what is there.
        checks: Dict[int, Callable[[], Awaitable[Optional[_Fix]]]] = {}
        if base is not None:
            for i, st in enumerate(strokes):
                if st.char != "" or (i > 0 and strokes[i - 1].char == ""):
                    continue
                end = i
                while end + 1 < len(strokes) and strokes[end + 1].char == "":
                    end += 1

                def check(i: int = i, end: int = end, base: str = base) -> Awaitable[Optional[_Fix]]:
                    return self._fix(base + (shown[i - 1] if i else ""), base + shown[end], end)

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
        if base is None:
            return
        # At the end, as a person looks over the field: a key the browser repeated is deleted.
        done = await self._fix(base + text, base + text, -1)
        if done is not None:
            await self._play(self._timing.plan(done.strokes)[0], self._on_fix_action)

    def _on_fix_action(self, a: KeyAction) -> None:
        if a.type == "down" and a.key == "Backspace" and self._on_backspace is not None:
            self._on_backspace()

    async def _fix(self, expected: str, wanted: str, end: int) -> Optional[_Fix]:
        """The strokes that leave the field holding ``wanted``.

        When it holds what ``expected`` is with keys the browser repeated; None
        when it holds ``expected`` or text the page changed. ``end`` is the last
        stroke they stand for.
        """
        actual = await self._input.text()  # type: ignore[attr-defined]
        if actual is None or actual == expected or not repeated_keys(expected, actual):
            return None
        return _Fix(_fix_strokes(actual, wanted), end)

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
                        await self._play(self._timing.plan(fix.strokes)[0], self._on_fix_action)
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
