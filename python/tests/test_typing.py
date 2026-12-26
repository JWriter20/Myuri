"""Typing-engine tests mirroring the TypeScript suite (js/test/typing.spec.ts)."""
import asyncio
import json
import statistics

import pytest

from myuri.cursor import Cursor
from myuri.drivers import Driver
from myuri.drivers.base import define_driver
from myuri.rng import make_rng
from myuri.typing_engine.markov import MarkovTyper
from myuri.typing_engine.timing import (
    REFERENCE_MEAN_GAP_MS,
    KeystrokeTiming,
    Stroke,
    log_gap_mean,
    needs_shift,
    strokes_for_text,
)
from myuri.typing_engine.field_check import field_holds, repair_of
from myuri.typing_engine.typer import FieldReading, HumanTyper, TypingMismatch

PARAGRAPH = (
    "Hello Sarah, thanks for getting back to me so quickly. I have attached the "
    "updated draft (version 4) and would love your thoughts before Monday. The "
    "main change is in section two, where we now explain how the numbers were "
    "collected. Let me know if anything is unclear!"
)


class VirtualClock:
    def __init__(self):
        self.t = 0.0

    def now(self):
        return self.t

    async def sleep(self, ms):
        self.t += ms


class RecordingInput:
    """Records (t, op, key); each call can cost ``latency`` ms like a real driver."""

    def __init__(self, clock, latency=0.0):
        self.clock = clock
        self.latency = latency
        self.log = []

    def _at(self, op, key):
        self.log.append((self.clock.t, op, key))
        self.clock.t += self.latency

    async def down(self, key):
        self._at("down", key)

    async def up(self, key):
        self._at("up", key)

    async def insert_text(self, text):
        self._at("insert", text)


def make_typer(seed, mistake_multiplier=0, wpm=80, latency=0.0):
    clock = VirtualClock()
    inp = RecordingInput(clock, latency)
    typer = HumanTyper(
        inp, mistake_multiplier=mistake_multiplier, wpm=wpm, rng=make_rng(seed), clock=clock
    )
    return typer, inp.log


def reconstruct(log):
    out = []
    for _, op, key in log:
        if op == "insert":
            out.append(key)
        if op != "down" or key == "Shift":
            continue
        if key == "Enter":
            out.append("\n")
        elif key == "Tab":
            out.append("\t")
        elif key == "Backspace":
            out = out[:-1]
        else:
            out.append(key)
    return "".join(out)


def assert_balanced(log):
    held = set()
    for t, op, key in log:
        if op == "down":
            assert key not in held, f"{key} pressed twice at {t}"
            held.add(key)
        elif op == "up":
            assert key in held, f"{key} released while up at {t}"
            held.discard(key)
    assert not held


@pytest.mark.asyncio
async def test_types_plain_text_exactly_without_mistakes():
    typer, log = make_typer(1)
    await typer.type("hello world")
    assert reconstruct(log) == "hello world"
    assert_balanced(log)


@pytest.mark.asyncio
async def test_emoji_is_a_single_insert():
    typer, log = make_typer(2)
    await typer.type("a👍b")
    assert [k for _, op, k in log if op == "insert"] == ["👍"]
    assert reconstruct(log) == "a👍b"


@pytest.mark.asyncio
async def test_newline_tab_mapped_to_keys():
    typer, log = make_typer(3)
    await typer.type("a\nb\tc")
    keys = [k for _, _, k in log]
    assert "Enter" in keys and "Tab" in keys
    assert "\n" not in keys and "\t" not in keys
    assert reconstruct(log) == "a\nb\tc"


@pytest.mark.asyncio
async def test_never_types_wrong_text_under_high_mistakes():
    for seed in range(30):
        typer, log = make_typer(seed, mistake_multiplier=5)
        await typer.type("Correctness, mostly!")
        assert reconstruct(log) == "Correctness, mostly!"
        assert_balanced(log)


@pytest.mark.asyncio
async def test_shift_held_exactly_for_shifted_keys():
    for seed in range(20):
        typer, log = make_typer(seed, mistake_multiplier=2)
        await typer.type('Hi NASA team: "Q4" results (50% up) are IN! ok?')
        shift = False
        for _, op, key in log:
            if key == "Shift":
                shift = op == "down"
            elif op == "down":
                assert shift == needs_shift(key), key
        assert_balanced(log)


@pytest.mark.asyncio
async def test_rollover_and_holds():
    typer, log = make_typer(7)
    await typer.type(PARAGRAPH)
    downs = [(t, k) for t, op, k in log if op == "down" and k != "Shift"]
    holds, overlaps = [], 0
    for i, (t, k) in enumerate(downs):
        up = next(ut for ut, op, uk in log if op == "up" and uk == k and ut >= t)
        holds.append(up - t)
        if i + 1 < len(downs) and up > downs[i + 1][0]:
            overlaps += 1
    # Recorded: letters ~100 ms, space ~80; rollover 35% of pairs.
    assert 65 < statistics.median(holds) < 140
    assert 0.15 < overlaps / (len(downs) - 1) < 0.6


@pytest.mark.asyncio
async def test_absolute_clock_absorbs_driver_latency():
    plain, plain_log = make_typer(11)
    await plain.type(PARAGRAPH)
    slow, slow_log = make_typer(11, latency=4)
    await slow.type(PARAGRAPH)

    def span(log):
        return log[-1][0] - log[0][0]

    # ~500 actions x 4 ms would add ~2 s if latency stacked.
    assert span(slow_log) - span(plain_log) < 200


@pytest.mark.asyncio
async def test_delete_all_with_modifier():
    typer, log = make_typer(5)
    await typer.delete_all(0, "Control")
    seq = [f"{op}:{k}" for _, op, k in log]
    assert seq[0] == "down:Control"
    assert 0 < seq.index("down:a") < seq.index("up:Control") < seq.index("down:Backspace")
    assert_balanced(log)


@pytest.mark.asyncio
async def test_releases_held_keys_when_driver_fails():
    clock = VirtualClock()
    inp = RecordingInput(clock)
    calls = {"n": 0}
    real_down = inp.down

    async def failing_down(key):
        calls["n"] += 1
        if calls["n"] == 4:
            raise RuntimeError("page closed")
        await real_down(key)

    inp.down = failing_down
    typer = HumanTyper(inp, mistake_multiplier=0, rng=make_rng(1), clock=clock)
    with pytest.raises(RuntimeError, match="page closed"):
        await typer.type("ABCDEF")
    assert_balanced(inp.log)


def test_hits_requested_wpm():
    text = PARAGRAPH * 4
    for wpm in (40, 80, 120):
        gaps = []
        for seed in range(10):
            _, down_at = KeystrokeTiming(wpm, make_rng(seed)).plan(strokes_for_text(text))
            gaps.append((down_at[-1] - down_at[0]) / (len(down_at) - 1))
        mean = sum(gaps) / len(gaps)
        target = 12000 / wpm
        assert abs(mean - target) / target < 0.12, (wpm, mean)


def test_pauses_inside_words_are_rare_and_short():
    gaps = []
    for seed in range(40):
        strokes = strokes_for_text(PARAGRAPH * 4)
        _, down_at = KeystrokeTiming(80, make_rng(seed)).plan(strokes)
        gaps += [
            down_at[i] - down_at[i - 1]
            for i in range(1, len(strokes))
            if strokes[i - 1].key.isalpha() and strokes[i].key.isalpha() and strokes[i].key.islower()
        ]
    over_1s = sum(g > 1000 for g in gaps) / len(gaps)
    assert 0 < over_1s < 0.002, over_1s
    assert sum(g > 600 for g in gaps) / len(gaps) < 0.008


def test_common_bigrams_are_faster_and_contexts_pause():
    def g(a, b):
        return log_gap_mean(Stroke(a), Stroke(b))

    assert g("t", "h") < g("t", "k")
    assert g("i", "n") < g("i", "j")
    assert g(" ", "t") > g("e", "t")
    assert g("e", ",") > g("e", "t")
    assert g("e", "Backspace") > g("Backspace", "Backspace")



def test_common_punctuation_is_typed_as_the_recordings_do():
    text = "Hi Ada, mail me at ada@example.com. Is it ok? Yes: it works! See x.org/a-b, ok. " * 3
    strokes = strokes_for_text(text)

    def is_mark(k):
        return len(k) == 1 and not (k.isalnum() or k == " ")

    gaps = {}
    for seed in range(100):
        _, down_at = KeystrokeTiming(80, make_rng(seed)).plan(strokes)
        chars = [(s.key, t) for s, t in zip(strokes, down_at) if len(s.key) == 1]
        for (a, ta), (b, tb) in zip(chars, chars[1:]):
            if a.isalpha() and b.isalpha():
                pair = "LL"
            elif a.isalpha() and is_mark(b):
                pair = "L" + b
            elif is_mark(a) and b.isalpha():
                pair = a + "L"
            else:
                continue
            gaps.setdefault(pair, []).append(tb - ta)

    def median(v):
        return sorted(v)[len(v) >> 1]

    def ratio(pair):
        return median(gaps[pair]) / median(gaps["LL"])

    # Recorded (the same typist, five machines): a letter into a common mark is
    # ~2-2.5x a letter gap, into '@', ':', '?' or '!' ~3-4.7x (Shift included),
    # and out of a mark into a letter ~0.9-1.5x.
    for p in ",.-/":
        assert 2 < ratio("L" + p) < 2.5, p
    for p in "@:?!":
        assert 3 < ratio("L" + p) < 4.7, p
    for p in ".-/@":
        assert 0.9 < ratio(p + "L") < 1.5, p
    # A rare symbol keeps the slower fit.
    assert log_gap_mean(Stroke("e"), Stroke("$")) > log_gap_mean(Stroke("e"), Stroke("@"))

# Cross-language parity: the same seed must give the TypeScript timeline
# (printed by js `new KeystrokeTiming(80, makeRng(1234)).plan(...)`, at rounded to 1 us).
GOLDEN_PLAN = json.loads(
    '[[0,"down","Shift"],[150.138,"down","H"],[276.092,"up","Shift"],[284.092,"down","i"],'
    '[297.862,"up","H"],[369.334,"up","i"],[529.019,"down"," "],[619.641,"up"," "],'
    '[910.929,"down","Shift"],[1093.017,"down","B"],[1123.103,"up","Shift"],'
    '[1164.295,"down","o"],[1178.364,"up","B"],[1217.533,"up","o"],[1308.057,"down","b"],'
    '[1382.742,"down",","],[1406.217,"up","b"],[1465.313,"up",","],[1502.589,"down"," "],'
    '[1563.887,"up"," "],[1672.56,"down","4"],[1795.569,"down","2"],[1796.19,"up","4"],'
    '[1886.526,"up","2"],[1891.073,"down"," "],[1951.806,"up"," "],[2075.193,"down","a"],'
    '[2139.73,"up","a"],[2166.736,"down","p"],[2290.634,"up","p"],[2346.642,"down","p"],'
    '[2450.055,"up","p"],[2511.596,"down","l"],[2599.563,"up","l"],[2619.658,"down","e"],'
    '[2683.935,"down","s"],[2692.66,"up","e"],[2750.473,"up","s"],[2767.385,"down","Shift"],'
    '[2994.89,"down","!"],[3062.948,"up","!"],[3076.917,"up","Shift"]]'
)


def test_timing_plan_matches_typescript():
    assert REFERENCE_MEAN_GAP_MS == pytest.approx(179.2139230838201, rel=1e-12)
    actions, _ = KeystrokeTiming(80, make_rng(1234)).plan(strokes_for_text("Hi Bob, 42 apples!"))
    assert [(a.type, a.key) for a in actions] == [(t, k) for _, t, k in GOLDEN_PLAN]
    for a, (at, _, _) in zip(actions, GOLDEN_PLAN):
        assert a.at == pytest.approx(at, abs=1e-3)


def test_markov_matches_typescript():
    rng = make_rng(99)
    history = MarkovTyper("the quick brown fox", 3, rng).run().history
    typed = "".join("<" if e.kind == "backspace" else e.chars for e in history)
    assert typed == "thd<e 1<quick brown fox"
    assert rng() == pytest.approx(0.7014950935263187, rel=1e-15)


# Regression: an AZERTY typo slip generated 'é', Playwright's press() threw
# "Unknown key" and typing aborted mid-field ("jane@" instead of the full email).
class _StrictKeyboardDriver(Driver):
    """Mimics Playwright: only named keys + printable US-layout ASCII are keys."""

    _NAMED = {"Enter", "Tab", "Backspace", "Shift"}

    def __init__(self):
        self.text = ""

    async def move(self, x, y):
        pass

    async def click(self, button="left"):
        pass

    async def down(self, key):
        if key in self._NAMED:
            if key == "Backspace":
                self.text = self.text[:-1]
            return
        if not (len(key) == 1 and 0x20 <= ord(key) <= 0x7E):
            raise RuntimeError(f'keyboard.down: Unknown key: "{key}"')
        self.text += key

    async def up(self, key):
        pass

    async def wheel(self, delta_x, delta_y):
        pass

    async def press(self, key, delay=None):
        raise AssertionError("typing should use down/up")

    async def insert_text(self, text):
        self.text += text

    async def evaluate(self, js, arg=None):
        return None


@pytest.mark.asyncio
async def test_cursor_type_completes_accented_text_on_strict_keyboard():
    driver = _StrictKeyboardDriver()
    cursor = Cursor(
        driver,
        seed=42,
        settings={"typing": {"mistake_multiplier": 4, "wpm": 2000}},
    )
    await cursor.type("josé@example.com")
    assert driver.text == "josé@example.com"


class RepeatingField:
    """A text field in a browser that repeats the last key pressed while it is held.

    Past 500 ms, every 31.25 ms (Camoucat's Windows timing), on a virtual clock.
    ``stall_at(n, key)`` is how long the host stalls right after sending the nth
    keydown (Shift not counted), before anything else.
    """

    def __init__(self, clock, stall_at=lambda n, key: 0):
        self.clock = clock
        self.stall_at = stall_at
        self.value = ""
        self.downs = 0
        self.repeated = 0
        self.log = []
        self._last = None

    def _type_key(self, key):
        if key == "Backspace":
            self.value = self.value[:-1]
        elif key == "Enter":
            self.value += "\n"
        elif len(key) == 1:
            self.value += key

    def _stop_repeat(self):
        if self._last is None:
            return
        key, at = self._last
        held = self.clock.t - at
        repeats = int((held - 500) // 31.25) + 1 if held > 500 else 0
        for _ in range(repeats):
            self._type_key(key)
        self.repeated += repeats
        self._last = None

    async def down(self, key):
        if key == "Shift":
            return
        self.log.append(key)
        self._stop_repeat()
        self._type_key(key)
        self._last = (key, self.clock.t)
        self.downs += 1
        self.clock.t += self.stall_at(self.downs, key)

    async def up(self, key):
        if self._last is not None and self._last[0] == key:
            self._stop_repeat()

    async def insert_text(self, text):
        self.value += text

    async def text(self):
        return self.value


STALL_TEXT = "Synthetic answer 7.6"


def test_stall_between_keydown_and_keyup_leaves_exactly_the_text():
    for n in (1, 3, 9, 15):
        clock = VirtualClock()
        # A 588 ms stall after the nth keydown, as a blocked event loop can hold a key.
        field = RepeatingField(clock, lambda i, key, n=n: 588 if i == n else 0)
        chars = []
        typer = HumanTyper(field, mistake_multiplier=0, rng=make_rng(4), clock=clock, on_character=lambda c, _ms: chars.append(c))
        asyncio.run(typer.type(STALL_TEXT))
        assert field.repeated > 0, f"stall at key {n}"
        assert field.value == STALL_TEXT
        # The characters retyped by the fix are reported as typed too.
        assert "".join(chars) == STALL_TEXT + STALL_TEXT[n:]


def test_stall_before_a_correction_corrects_from_the_field_not_a_count():
    corrected = 0
    for seed in range(40):
        probe = RepeatingField(VirtualClock())
        asyncio.run(HumanTyper(probe, mistake_multiplier=3, rng=make_rng(seed), clock=VirtualClock()).type(STALL_TEXT))
        if "Backspace" not in probe.log or probe.log.index("Backspace") < 1:
            continue
        first = probe.log.index("Backspace")
        clock = VirtualClock()
        field = RepeatingField(clock, lambda i, key, first=first: 588 if i == first else 0)
        asyncio.run(HumanTyper(field, mistake_multiplier=3, rng=make_rng(seed), clock=clock).type(STALL_TEXT))
        assert field.repeated > 0, f"seed {seed}"
        assert field.value == STALL_TEXT, f"seed {seed}"
        corrected += 1
    assert corrected > 5


def test_keyup_is_sent_on_the_typing_clock_not_once_the_page_handled_the_keydown():
    import time

    sent = []
    busy = asyncio.Lock()

    def handler(op):
        async def send(key):
            sent.append((op, key, time.monotonic() * 1000))
            # A busy page: each key takes 400 ms to handle, one after another; a send is answered once it is handled.
            async with busy:
                await asyncio.sleep(0.4)
        return send

    class Busy:
        down = staticmethod(handler("down"))
        up = staticmethod(handler("up"))

    asyncio.run(HumanTyper(Busy(), mistake_multiplier=0, rng=make_rng(2)).type("B3"))
    downs = {}
    for op, key, at in sent:
        if op == "down":
            downs[key] = at
        else:
            assert at - downs[key] < 300, key


def test_a_field_that_shows_its_text_in_capitals_is_left_alone():
    clock = VirtualClock()

    class Capitals(RepeatingField):
        async def text(self):
            return self.value.upper()

    field = Capitals(clock)
    result = asyncio.run(HumanTyper(field, mistake_multiplier=3, rng=make_rng(7), clock=clock).type("abc def"))
    assert field.value == "abc def"
    assert result.verified


class DroppingField:
    """A field that loses the nth keydown (Shift not counted), as a page busy with another key can."""

    def __init__(self, lose):
        self.lose = lose
        self.value = ""
        self.downs = 0

    async def down(self, key):
        if key == "Shift":
            return
        self.downs += 1
        if self.downs == self.lose:
            return
        if key == "Backspace":
            self.value = self.value[:-1]
        elif len(key) == 1:
            self.value += key

    async def up(self, key):
        pass

    async def text(self):
        return self.value


class MaskedField:
    """A field whose page keeps only digits and shows them through ``mask`` (``#`` a digit); may lose the nth keydown."""

    def __init__(self, mask, lose=0):
        self.mask = mask
        self.lose = lose
        self.digits = ""
        self.downs = 0

    def shown(self):
        out, d = "", 0
        for c in self.mask:
            if d == len(self.digits):
                break
            if c == "#":
                out += self.digits[d]
                d += 1
            else:
                out += c
        return out

    async def down(self, key):
        if key == "Shift":
            return
        self.downs += 1
        if self.downs == self.lose:
            return
        if key == "Backspace":
            self.digits = self.digits[:-1]
        elif key.isdigit() and len(self.digits) < self.mask.count("#"):
            self.digits += key

    async def up(self, key):
        pass

    async def text(self):
        return self.shown()


class FocusedPage:
    """One-character boxes that each pass the focus on once they hold a character (a code entry), or, with ``thief``, a single
    field the page takes the focus from after the nth keydown or insert (with ``steal``, after the nth reading of the field).
    Keys and inserted text go to the focused element, as in a browser."""

    def __init__(self, boxes, thief=0, lose=0, steal=0):
        self.boxes, self.thief, self.lose, self.steal = boxes, thief, lose, steal
        # One slot more, for the element that takes the focus.
        self.fields = [""] * (boxes + 1)
        self.focus = 0
        self.downs = 0
        self.reads = 0
        self.keys = []

    async def down(self, key):
        if key != "Shift":
            self._key(key)

    async def insert_text(self, text):
        self._key(text)

    def _key(self, key):
        self.keys.append((key, self.focus))
        self.downs += 1
        if self.downs != self.lose:
            if key == "Backspace":
                self.fields[self.focus] = self.fields[self.focus][:-1]
            elif len(key) == 1:
                self.fields[self.focus] += key
                if self.boxes > 1 and self.focus < self.boxes - 1:
                    self.focus += 1
        if self.downs == self.thief:
            self.focus = self.boxes

    async def up(self, key):
        pass

    async def text(self):
        return self.fields[self.focus]

    async def field(self):
        read = FieldReading(str(self.focus), self.fields[self.focus])
        self.reads += 1
        if self.reads == self.steal:
            self.focus = self.boxes
        return read


def test_boxes_that_pass_the_focus_on_get_the_whole_code_and_no_key_more():
    page = FocusedPage(8)
    result = asyncio.run(HumanTyper(page, mistake_multiplier=0, rng=make_rng(3), clock=VirtualClock()).type("H4FTZIW7"))
    assert "".join(page.fields) == "H4FTZIW7"
    assert [k for k, _ in page.keys] == list("H4FTZIW7")
    assert (result.verified, result.reason) == (False, "focus moved")


def test_a_key_a_single_field_lost_is_still_retyped():
    page = FocusedPage(1, lose=3)
    result = asyncio.run(HumanTyper(page, mistake_multiplier=0, rng=make_rng(4), clock=VirtualClock()).type("Synthetic"))
    assert page.fields[0] == "Synthetic"
    assert result.verified


def test_no_fix_goes_into_an_element_that_took_the_focus():
    # The first key is lost, then the page moves the focus: the fix that key needs would land in the other element.
    page = FocusedPage(1, lose=1, thief=4)
    result = asyncio.run(HumanTyper(page, mistake_multiplier=0, rng=make_rng(4), clock=VirtualClock()).type("Synthetic"))
    assert [k for k, at in page.keys if at != 0] == list("hetic")
    assert (result.verified, result.reason) == (False, "focus moved")


def test_not_even_the_first_key_of_a_fix_goes_into_an_element_that_took_the_focus():
    # A key is lost; the page takes the focus right after the reading that finds it missing, before the fix's first Backspace.
    page = FocusedPage(1, lose=3, steal=2)
    result = asyncio.run(HumanTyper(page, mistake_multiplier=0, rng=make_rng(4), clock=VirtualClock()).type("Synthetic"))
    assert [k for k, at in page.keys if at != 0] == []
    assert page.fields[1] == ""
    assert (result.verified, result.reason) == (False, "focus moved")


def test_no_inserted_key_of_a_fix_goes_into_an_element_that_took_the_focus():
    # No US key types these: the fix retypes them as inserts. The page takes the focus after the fix's first insert.
    page = FocusedPage(1, lose=2, thief=7)
    result = asyncio.run(HumanTyper(page, mistake_multiplier=0, rng=make_rng(4), clock=VirtualClock()).type("éèêë"))
    assert [k for k, _ in page.keys] == ["é", "è", "ê", "ë", "Backspace", "Backspace", "è"]
    assert page.fields == ["éè", ""]
    assert (result.verified, result.reason) == (False, "focus moved")


class _OwnReaderDriver(Driver):
    """Reads the field its own way (an overridden ``field_text``), never through ``FIELD_TEXT_JS``."""

    def __init__(self, texts):
        self.texts = list(texts)

    async def move(self, x, y):
        pass

    async def click(self, button="left", click_count=1, hold_ms=None):
        pass

    async def down(self, key):
        pass

    async def up(self, key):
        pass

    async def wheel(self, delta_x, delta_y):
        pass

    async def press(self, key, delay=None):
        pass

    async def evaluate(self, js, arg=None):
        raise AssertionError("reads its own way")

    async def field_text(self):
        return self.texts.pop(0)


def test_a_drivers_own_field_text_is_its_field_reading_even_when_null():
    # It cannot tell nothing focused from a field it cannot read: the same key either way, so the typer keeps checking it.
    async def run(driver):
        return [await driver.field() for _ in range(3)]

    expected = [FieldReading("", "ab"), FieldReading("", None), FieldReading("", "abc")]
    assert asyncio.run(run(_OwnReaderDriver(["ab", None, "abc"]))) == expected
    texts = ["ab", None, "abc"]

    async def own():
        return texts.pop(0)

    async def nothing(*_):
        raise AssertionError("reads its own way")

    functions = define_driver(
        move=nothing, click=nothing, down=nothing, up=nothing, wheel=nothing, press=nothing, evaluate=nothing, field_text=own,
    )
    assert asyncio.run(run(functions)) == expected


def test_a_key_the_page_lost_is_retyped():
    for lose in (2, 7, 12, 19):
        field = DroppingField(lose)
        result = asyncio.run(HumanTyper(field, mistake_multiplier=0, rng=make_rng(4), clock=VirtualClock()).type(STALL_TEXT))
        assert field.value == STALL_TEXT, f"lost key {lose}"
        assert result.verified


def test_a_phone_mask_formatting_is_the_text_and_a_lost_digit_is_retyped():
    clean = MaskedField("(###) ###-####")
    asyncio.run(HumanTyper(clean, mistake_multiplier=0, rng=make_rng(5), clock=VirtualClock()).type("5551234567"))
    assert clean.shown() == "(555) 123-4567"
    lossy = MaskedField("(###) ###-####", 6)
    result = asyncio.run(HumanTyper(lossy, mistake_multiplier=0, rng=make_rng(5), clock=VirtualClock()).type("5551234567"))
    assert lossy.shown() == "(555) 123-4567"
    assert result.verified


def test_a_date_mask_formatting_is_the_text_with_or_without_its_slashes():
    for text in ("12252026", "12/25/2026"):
        lossy = MaskedField("##/##/####", 3)
        asyncio.run(HumanTyper(lossy, mistake_multiplier=0, rng=make_rng(6), clock=VirtualClock()).type(text))
        assert lossy.shown() == "12/25/2026", text


def test_an_unread_field_is_reported_and_one_the_page_keeps_changing_raises():
    class Unread(DroppingField):
        async def text(self):
            return None

    result = asyncio.run(HumanTyper(Unread(0), mistake_multiplier=0, rng=make_rng(1), clock=VirtualClock()).type("abc"))
    assert not result.verified
    assert "no text field has the focus" in result.reason

    class Stuck(DroppingField):
        async def text(self):
            return "zzz"

    with pytest.raises(TypingMismatch):
        asyncio.run(HumanTyper(Stuck(0), mistake_multiplier=0, rng=make_rng(1), clock=VirtualClock()).type("abc"))


def test_field_holds_compares_with_the_text_as_the_page_formats_it():
    for a, w in [("(555) 123-4567", "5551234567"), ("5551234567", "555-123-4567"), ("12/25/2026", "12252026"), ("ABC DEF", "abc def"), ("(555) 123-", "555123"), ("$1,250", "1250"), ("+1 (555) 123-4567", "15551234567")]:
        assert field_holds(a, w), (a, w)
    # An emoji or other symbol is typed, not the page's formatting.
    symbols = [("ok", "ok 😀😁"), ("ok 😀", "ok"), ("hi", "hi ©"), ("hi^", "hi")]
    for a, w in [("Synnnnnthetic", "Synthetic"), ("Syntetic", "Synthetic"), ("(555) 123-456", "5551234567"), ("1225/2026", "12/25/2026"), ("abc", "Abc"), ("ab", "a b"), ("abcx", "abc"), *symbols]:
        assert not field_holds(a, w), (a, w)
    assert repair_of("Synnnnnthetic", "Synthetic") == (10, "thetic")
    assert repair_of("(555) 1233-4567", "5551234567") == (6, "4567")
    assert repair_of("(555) 123-456", "5551234567") == (0, "7")

class _BusyDriver(Driver):
    """A busy page: each key is answered once the page has handled it, one after another."""

    def __init__(self):
        self.sent = []
        self._page = asyncio.Lock()

    async def _handle(self, op, key):
        self.sent.append(f"{op}:{key}")
        async with self._page:
            await asyncio.sleep(0.3)

    async def move(self, x, y):
        pass

    async def click(self, button="left"):
        pass

    async def down(self, key):
        await self._handle("down", key)

    async def up(self, key):
        await self._handle("up", key)

    async def wheel(self, delta_x, delta_y):
        pass

    async def press(self, key, delay=None):
        raise AssertionError("a key goes through down/up")

    async def evaluate(self, js, arg=None):
        return None


@pytest.mark.asyncio
async def test_cursor_key_sends_the_keyup_on_the_typing_clock_not_once_the_page_handled_the_keydown():
    import time

    driver = _BusyDriver()
    cursor = Cursor(driver, seed=5)
    start = time.monotonic()
    pressing = asyncio.ensure_future(cursor.key("Control+a"))
    # Every key is sent within the chord's own timing (well under the 4 x 300 ms the page takes to answer).
    await asyncio.sleep(0.6)
    ups_sent_by = sum(s.startswith("up:") for s in driver.sent)
    await pressing
    assert driver.sent[:2] == ["down:Control", "down:a"]
    assert sorted(driver.sent[2:]) == ["up:Control", "up:a"]
    assert ups_sent_by == 2
    assert time.monotonic() - start > 1.1


def test_press_inserts_a_key_no_us_key_produces():
    class Recorder:
        def __init__(self):
            self.sent = []

        async def down(self, key):
            self.sent.append(f"down:{key}")

        async def up(self, key):
            self.sent.append(f"up:{key}")

        async def insert_text(self, text):
            self.sent.append(f"insert:{text}")

    rec = Recorder()
    typer = HumanTyper(rec, rng=make_rng(2), clock=VirtualClock())

    async def both():
        await typer.press("é")
        await typer.press("😀")

    asyncio.run(both())
    assert rec.sent == ["insert:é", "insert:😀"]
