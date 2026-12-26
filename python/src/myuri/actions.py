"""Smart actions: clicking, scrolling and typing as a person does, on any host.

:class:`Actions` owns the timing and motion of every input, and the decisions
around a click: scroll the element into view, choose a point a person would,
check that a press there reaches the element, and try again when it does not.
The host owns the shape of each event: it sends a move, press or key however
its browser takes them.

Each action is a flow, a generator that yields the host's calls. :func:`run_sync`
runs it on a host whose calls return their results; :func:`run_async` awaits
them. ``Actions.run`` picks the one the host needs.

The parts (:data:`PARTS`) are the steps a flow is built from. Pass ``parts`` to
replace any of them; the rest, and the flows that call them, stay myuri's. A
part is called as ``fn(host, *args, default=, rng=, play=)``:

- ``move(x, y)``: move the cursor to (x, y).
- ``press(button, click_count)``: press where the cursor is.
- ``point(box, attempt)``: the ``(x, y)`` in a :class:`BoundingBox` to press.
- ``reaches(target, x, y, pressing)``: why a press at (x, y) would miss
  ``target``, or None.
- ``into_view(target)``: scroll ``target`` into view: the wheel over the
  scroller that can move it (a nested list, one that hides its overflow and
  scrolls by the page's handler, a frame or the page), pass after pass while
  it comes closer.
- ``wheel(dx, dy)``: turn the wheel.
- ``type(text)`` and ``key(key)``: type text, or press a key or chord.

``default(*args)`` runs myuri's part (with the same arguments when given none),
``rng`` is the action stream, and ``play(steps)`` plays a timeline (see
:func:`validate_steps`). In an async host each returns an awaitable, and the
part may return one.
"""
from __future__ import annotations

import inspect
import itertools
import math
from dataclasses import replace
from typing import Any, Callable, Dict, Generator, List, Mapping, Optional, Protocol, Sequence, Tuple, Union

from .geometry import get_random_box_point, should_overshoot
from .motion.click_model import retry_pause_ms
from .page_functions import FRAME_VIEW_JS, HIT_TEST_JS, SCROLL_EDGE, SCROLL_PAD, SCROLL_PLAN_JS, SETTLE_JS
from .plan import _MIN_TRACKPAD_DELTA, CLICK_RUN_MS, WheelSpec, move_with, plan_click, plan_point, plan_press, plan_type, wheel_steps, wheel_style_for
from .rng import Rng
from .settings import MyuriSettings, resolve_settings
from .target_os import check_os
from .types import BoundingBox, Vector

Flow = Generator[Any, Any, Any]

PARTS = ("move", "press", "point", "reaches", "into_view", "wheel", "type", "key")

SCROLL_PASSES = 3
"""Scroll plans played without bringing the element closer before it is taken
as in view as far as it goes. A pass that brings it closer than any before is
not counted: a person keeps scrolling while the target comes."""

SCROLL_PASSES_MAX = 12
"""Scroll plans played at most for one scroll into view, a safety stop for a page that keeps moving the target."""

SETTLE_FRAMES = {"still": 3, "begin": 12, "timeout": 1500}
"""How a scroll is waited for to land: the element and its scroll stay the
same over ``still`` animation frames in a row; a scroll that has not moved it
is given ``begin`` frames to start; ``timeout`` ms is only a safety stop (see
``SETTLE_JS``). Frames, not a fixed pause."""

AIM_GRID = 3
"""Cells a side of the grid the target's visible part is looked at in, for the part it is on top at."""

# Until the wheel is calibrated, a scroll into view of more than ``min_px`` page
# px turns only ``share`` of it first and measures how far the page moved, so
# the rest lands where it should (see actions.ts).
WHEEL_PROBE = {"min_px": 400, "share": 0.5}
# The range a learned wheel scale (wheel px per page px) is clamped to.
WHEEL_SCALE_RANGE = (0.3, 3.0)


def wheel_scale_from(sent: float, moved: float) -> Optional[float]:
    """A wheel scale learned from ``sent`` wheel px moving the page ``moved`` px, or None when they don't say."""
    if not (abs(sent) > 10 and abs(moved) > 10) or (sent > 0) != (moved > 0):
        return None
    return min(WHEEL_SCALE_RANGE[1], max(WHEEL_SCALE_RANGE[0], _js_round((sent / moved) * 100) / 100))

_BUTTONS = ("left", "right", "middle")

CUT_OFF = (
    "element is outside the visible part of its frame and no wheel can scroll it into view "
    "(a humanized action only does what real input can; Playwright scrolls from script with humanize off)"
)
"""Why a click misses a target in a frame that is out of view, with nothing of
it showing, when no wheel in its window or one around it scrolls it into view
(the plan's ``cutOff``)."""


def _shifted(rect: Mapping[str, float], dx: float, dy: float) -> Dict[str, float]:
    return {**rect, "x": rect["x"] + dx, "y": rect["y"] + dy}


def _common(a: Mapping[str, float], b: Mapping[str, float]) -> Dict[str, float]:
    """What two boxes share; a width or height of 0 or less when they share nothing."""
    x, y = max(a["x"], b["x"]), max(a["y"], b["y"])
    return {
        "x": x, "y": y,
        "width": min(a["x"] + a["width"], b["x"] + b["width"]) - x,
        "height": min(a["y"] + a["height"], b["y"] + b["height"]) - y,
    }


# The least width and height (px) of a part to press, as SCROLL_PLAN_JS takes for its region.
USABLE = 6


def _usable(rect: Mapping[str, float]) -> bool:
    return rect["width"] >= USABLE and rect["height"] >= USABLE


class Host(Protocol):
    """What :class:`Actions` drives. Each call returns its result, or an
    awaitable of it on an async host; ``now`` is always synchronous.

    A host whose targets can be in frames may also have ``frames(target)``: the
    frame elements around the target's window, innermost first, as targets
    ``evaluate`` takes (none for a target in the page's own window). With it,
    what a frame around the target cuts off is not in view: it is scrolled to
    in the window that shows it, and a press there misses. Without it, a
    target in a frame is taken to show wherever the page does."""

    def move(self, x: float, y: float) -> Any: ...
    def click(self, button: str, click_count: int, hold_ms: float) -> Any:
        """Press and release, holding the button ``hold_ms``; ``click_count`` is the press's place in a run."""
    def down(self, button: str) -> Any: ...
    def up(self, button: str) -> Any: ...
    def wheel(self, dx: float, dy: float) -> Any: ...
    def key_down(self, key: str) -> Any: ...
    def key_up(self, key: str) -> Any: ...
    def insert_text(self, text: str) -> Any: ...
    def evaluate(self, target: Any, fn: str, arg: Any) -> Any:
        """Run the page function ``(el, arg) => ...`` on the target's element, in its own window, awaiting a promise it returns."""
    def offset(self, target: Any) -> Any:
        """``(dx, dy)`` from the target's window to the page, or None when the target has no element."""
    def viewport(self) -> Any:
        """``(width, height)`` of the page."""
    def now(self) -> float:
        """Milliseconds on a monotonic clock."""
    def sleep(self, ms: float) -> Any: ...


class Missed(RuntimeError):
    """A click could not reach its element; the message says why."""


def run_sync(flow: Flow) -> Any:
    """Run a flow on a host whose calls return their results."""
    value: Any = None
    while True:
        try:
            value = flow.send(value)
        except StopIteration as stop:
            return stop.value


async def run_async(flow: Flow) -> Any:
    """Run a flow on a host whose calls return awaitables. A call's error is
    raised in the flow, where it was made."""
    value: Any = None
    error: Optional[BaseException] = None
    while True:
        try:
            item = flow.throw(error) if error is not None else flow.send(value)
        except StopIteration as stop:
            return stop.value
        value, error = None, None
        try:
            value = (await item) if inspect.isawaitable(item) else item
        except BaseException as e:  # noqa: BLE001 -- raised in the flow
            error = e


def _number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def validate_steps(steps: Any) -> List[Tuple[str, Tuple, float]]:
    """
    The steps of a timeline as ``(kind, args, t)``, or ValueError naming the
    first bad step. Nothing is played unless every step is valid.

        ('move', x, y, t)   ('down', button, t)   ('up', button, t)
        ('wheel', dx, dy, t)   ('key', key, 'down' | 'up', t)   ('text', text, t)

    t is milliseconds from the start of the timeline, non-decreasing.
    """
    if isinstance(steps, (str, bytes, Mapping)) or not hasattr(steps, "__iter__"):
        raise ValueError(f"play() takes a list of steps, got {steps!r}")
    plan: List[Tuple[str, Tuple, float]] = []
    last = 0.0
    for i, step in enumerate(steps):
        def bad(why: str) -> ValueError:
            return ValueError(f"play() step {i} {step!r}: {why}")

        if not isinstance(step, (tuple, list)) or not step or not isinstance(step[0], str):
            raise bad('a step is a tuple such as ("move", x, y, t)')
        kind, *args = step
        arity = {"move": 3, "down": 2, "up": 2, "wheel": 3, "key": 3, "text": 2}.get(kind)
        if arity is None:
            raise bad("the kind must be move, down, up, wheel, key or text")
        if len(args) != arity:
            raise bad(f"{kind} takes {arity} values after the kind")
        *values, t = args
        if not _number(t) or t < 0:
            raise bad("t must be a finite number of milliseconds, at least 0")
        if t < last:
            raise bad(f"t goes back in time ({t} after {last})")
        last = t
        if kind in ("move", "wheel") and not all(_number(v) for v in values):
            raise bad(f"{kind} takes finite numbers")
        if kind in ("down", "up") and values[0] not in _BUTTONS:
            raise bad(f"the button must be one of {_BUTTONS}")
        if kind == "key" and (not isinstance(values[0], str) or not values[0] or values[1] not in ("down", "up")):
            raise bad('key takes a key name and "down" or "up"')
        if kind == "text" and not isinstance(values[0], str):
            raise bad("text takes a string")
        plan.append((kind, tuple(values), float(t)))
    return plan


def _js_round(v: float) -> int:
    return math.floor(v + 0.5)


def _key_steps(steps: Sequence[Tuple[float, str, str]]) -> List[Tuple]:
    return [("text", key, t) if action == "insert" else ("key", key, action, t) for t, action, key in steps]


class Actions:
    """
    The smart actions on one host, for a person on ``os`` (the OS the browser
    claims). ``rng`` is the random stream every draw comes from, so one seed
    replays the same actions. ``device`` is what the wheel is ('mouse' or
    'trackpad'; ``settings.scroll.device`` by default), ``wpm`` the typing speed (``settings.typing.wpm`` by default),
    and ``parts`` replaces parts by name (see the module).

    The tuning attributes apply to the actions that follow: ``move_speed``
    (a multiplier), ``overshoot_threshold`` (px; a longer move overshoots and
    corrects), ``hold_ms`` (a fixed hold for each press), ``finish_position``
    (where a scroll leaves the element) and ``scroll_passes``.
    """

    def __init__(
        self,
        host: Host,
        rng: Rng,
        *,
        os: Optional[str] = None,
        settings: Union[MyuriSettings, Dict[str, Any], None] = None,
        device: Optional[str] = None,
        asynchronous: bool = False,
        parts: Optional[Mapping[str, Callable[..., Any]]] = None,
    ) -> None:
        check_os(os)
        unknown = sorted(set(parts or ()) - set(PARTS))
        if unknown:
            raise TypeError(f"myuri: {unknown[0]!r} is not a part; the parts are {', '.join(PARTS)}")
        if not isinstance(settings, MyuriSettings):
            resolved = resolve_settings(settings)
            resolved.scroll.wheel.style = wheel_style_for(os, settings)
            settings = resolved
        self.host = host
        self.rng = rng
        self.os = os
        self.settings = settings
        self.device = device or settings.scroll.device
        self.asynchronous = asynchronous
        self.parts: Dict[str, Callable[..., Any]] = dict(parts or {})
        self.move_speed: float = settings.mouse.speed_factor
        self.overshoot_threshold: float = settings.overshoot.threshold
        self.hold_ms: Optional[float] = None
        self.finish_position: float = settings.scroll.finish_position
        self.speed_factor: float = settings.scroll.speed_factor
        self.speed_irregularity: float = settings.scroll.realism.speed_irregularity
        self.scroll_passes: int = SCROLL_PASSES
        # Wheel px per page px, read from each scroll into view (browsers,
        # drivers and DPRs move the page more or less than a delta asks); None
        # until then. The default wheel part divides by it, and sizes a flick's
        # notches so it covers the page px a recorded one does.
        self.wheel_scale: Optional[float] = None
        # Wheel px the default wheel part last sent; NaN when a replaced part sent them.
        self._wheel_sent = math.nan
        # Where the cursor is, in page px; None until known. Before the first
        # move it is only where the person's hand is taken to be.
        self.cursor: Optional[Vector] = None
        self._placed = False
        self._moved_at = -math.inf
        self._released_at = -math.inf
        # A wheel over a list that hides its overflow moved nothing during this click: such lists are not scrollers.
        self._lists_still = False
        # A check run just before the button goes down; a reason is a miss. Set by click for its press.
        self._at_press: Optional[Callable[[], Flow]] = None

    def run(self, flow: Flow) -> Any:
        """Run a flow as the host needs: its result, or an awaitable of it."""
        return run_async(flow) if self.asynchronous else run_sync(flow)

    def moved(self, x: float, y: float) -> None:
        """Record a move the host made outside these flows."""
        self.cursor = Vector(x, y)
        self._placed = True
        self._moved_at = self.host.now()

    def _part(self, name: str, *args: Any) -> Flow:
        default = getattr(self, "_default_" + name)
        fn = self.parts.get(name)
        if fn is None:
            return (yield from default(*args))
        return (yield fn(
            self.host,
            *args,
            default=lambda *a: self.run(default(*(a or args))),
            rng=self.rng,
            play=lambda steps: self.run(self.play(steps)),
        ))

    def _wait(self, ms: float) -> Flow:
        if ms > 0:
            yield self.host.sleep(ms)

    def _here(self) -> Flow:
        if self.cursor is None:
            width, height = yield self.host.viewport()
            self.cursor = Vector(self.rng() * width, self.rng() * height)
        return self.cursor

    # ---- flows ----------------------------------------------------------------

    def play(self, steps: Any) -> Flow:
        """Play a timeline, each step at its time from the start; a late step
        delays only itself."""
        host = self.host
        timeline = validate_steps(steps)
        start = host.now()
        for kind, values, t in timeline:
            # A timer may fire early, so wait until the step is due. The clock is
            # read once a pass: a second read is later, and can be past the step.
            while (wait := start + t - host.now()) > 0:
                yield host.sleep(wait)
            if kind == "move":
                yield host.move(*values)
                self.moved(*values)
            elif kind == "down":
                yield host.down(values[0])
            elif kind == "up":
                yield host.up(values[0])
                self._released_at = host.now()
            elif kind == "wheel":
                yield host.wheel(*values)
            elif kind == "key":
                yield (host.key_down if values[1] == "down" else host.key_up)(values[0])
            else:
                yield host.insert_text(values[0])

    def move(self, x: float, y: float) -> Flow:
        """Move the cursor to (x, y)."""
        return (yield from self._part("move", x, y))

    def press(self, button: str = "left", click_count: int = 1, modifiers: Sequence[str] = ()) -> Flow:
        """Press where the cursor is, ``click_count`` times, holding ``modifiers``."""
        held = []
        try:
            for key in modifiers:
                yield self.host.key_down(key)
                held.append(key)
            yield from self._part("press", button, click_count)
            self._released_at = self.host.now()
        finally:
            for key in reversed(held):
                yield self.host.key_up(key)

    def click_at(self, x: float, y: float, button: str = "left", click_count: int = 1) -> Flow:
        """Move to (x, y) and press there."""
        yield from self._part("move", x, y)
        yield from self.press(button, click_count)

    def wheel(self, dx: float, dy: float) -> Flow:
        """Scroll ``dy`` px down, then ``dx`` px right."""
        return (yield from self._part("wheel", dx, dy))

    def type(self, text: str) -> Flow:
        """Type ``text`` into what has focus."""
        return (yield from self._part("type", text))

    def key(self, key: str) -> Flow:
        """Press a key or chord in Playwright's notation ('Enter', 'Control+a')."""
        return (yield from self._part("key", key))

    def into_view(self, target: Any) -> Flow:
        """Scroll ``target`` into view with the wheel."""
        self._lists_still = False
        return (yield from self._part("into_view", target))

    def _around(self, target: Any, page: Optional[Dict[str, float]] = None) -> Flow:
        """The frames around ``target``, outermost first, each as ``{frame, x,
        y, box, clip, scrolls}`` in page px (``FRAME_VIEW_JS``): where the window holding
        the frame element is, and the frame's own window and what shows of it.
        None on a host that does not say. ``page`` is the page's viewport,
        which ``clip`` is then also cut to."""
        frames = getattr(self.host, "frames", None)
        around: List[Dict[str, Any]] = []
        x = y = 0.0
        shown = page
        for frame in reversed((yield frames(target)) if frames else ()):
            view = yield self.host.evaluate(frame, FRAME_VIEW_JS, shown and _shifted(shown, -x, -y))
            here = {**view, "frame": frame, "x": x, "y": y, "box": _shifted(view["box"], x, y), "clip": _shifted(view["clip"], x, y)}
            around.append(here)
            x, y, shown = here["box"]["x"], here["box"]["y"], here["clip"]
        return around

    def measure(self, target: Any) -> Flow:
        """The scroll plan of ``target`` in page px (``SCROLL_PLAN_JS``), or
        None when it is not visible. When nothing in the target's own window
        brings it into view, the scroll is that of the nearest window around
        it that does."""
        offset = yield self.host.offset(target)
        if offset is None:
            return None
        dx, dy = offset
        here = yield from self._here()
        width, height = yield self.host.viewport()
        around = yield from self._around(target, {"x": 0, "y": 0, "width": width, "height": height})
        step = self._wheel_step()

        def args(x: float, y: float, of: Optional[Dict[str, Any]], part: Optional[Dict[str, float]] = None) -> Dict[str, Any]:
            """A plan in the window at (x, y) on the page, which is that of the frame ``of``."""
            arg: Dict[str, Any] = {
                "finishPosition": self.finish_position, "pad": SCROLL_PAD, "edge": SCROLL_EDGE, "step": step,
                "fromX": here.x - x, "fromY": here.y - y,
                "page": {"x": -x, "y": -y, "width": width, "height": height},
            }
            if of is not None:
                arg["clip"] = _shifted(of["clip"], -x, -y)
                arg["still"] = not of["scrolls"]
            if part is not None:
                arg["part"] = _shifted(part, -x, -y)
            if self._lists_still:
                arg["lists"] = False
            return arg

        plan = yield self.host.evaluate(target, SCROLL_PLAN_JS, args(dx, dy, around[-1] if around else None))
        if plan is None:
            return None
        plan["hoverX"] += dx
        plan["hoverY"] += dy
        for rect in (plan["region"], plan["box"]):
            if rect is not None:
                rect["x"] += dx
                rect["y"] += dy
        if not around:
            return plan
        clip = around[-1]["clip"]
        # A wheel moves the target up or down, so the columns the frames show stay
        # as they are: a target outside of them is not scrolled for, in any window.
        narrow = not plan["inView"] and _common(plan["box"], clip)["width"] < USABLE
        if not narrow and (plan["inView"] or abs(plan["deltaY"]) >= 1):
            return plan
        # Each window around the target, for the part of the target the frames
        # inside it show at all: what a frame cuts off, only its own scroll shows.
        part = plan["box"]
        for i in range(len(around) - 1, -1, -1):
            box = around[i]["box"]
            part = _common(part, box)
            if not (part["width"] > 0 and part["height"] > 0):
                break
            if narrow:
                continue
            x, y = around[i]["x"], around[i]["y"]
            outer = yield self.host.evaluate(
                around[i]["frame"], SCROLL_PLAN_JS, args(x, y, around[i - 1] if i else None, part))
            if outer is not None and not outer["inView"] and abs(outer["deltaY"]) >= 1:
                plan.update(
                    deltaY=outer["deltaY"], hoverX=outer["hoverX"] + x, hoverY=outer["hoverY"] + y,
                    isPage=outer["isPage"], scroller=outer.get("scroller"), window=i, room=outer.get("room"),
                    wheelOnly=outer.get("wheelOnly", False), offset=outer.get("offset"))
                return plan
        if narrow:
            plan["deltaY"] = 0
        # Cut off: a frame's window leaves no part of the target to press, or what
        # is around a frame clips it where the page itself would show it.
        on_page = _common(plan["box"], {"x": 0, "y": 0, "width": width, "height": height})
        if not _usable(part) or (not _usable(_common(plan["box"], clip)) and _usable(on_page)):
            plan["cutOff"] = True
        return plan

    def click(
        self,
        target: Any,
        *,
        button: str = "left",
        click_count: int = 1,
        modifiers: Sequence[str] = (),
        position: Optional[Mapping[str, float]] = None,
        force: bool = False,
        press: bool = True,
        timeout: Optional[float] = None,
        attempts: Optional[int] = None,
    ) -> Flow:
        """
        Scroll ``target`` into view, move onto it and press, as a person does.
        ``position`` is a point from the element's padding box, as Playwright
        takes it; without it, the point is chosen in the element's visible
        part, where the element is on top (not under a caption or bar drawn
        over part of it). Unless ``force``, the press must reach the element:
        it is checked once the cursor is there, and again just before the
        button goes down, since a scroll still landing or a page moving the
        target can carry it off the pointer meanwhile. A miss is tried again
        once the target has settled and the person has looked again
        (``retry_pause_ms``), until ``attempts`` tries or ``timeout`` ms (0 or
        None: no limit), then raises :class:`Missed`. With ``press=False`` the
        cursor stops on the element.
        """
        # What one click learned of the lists it wheeled is not kept for later measures.
        try:
            yield from self._click(target, button, click_count, modifiers, position, force, press, timeout, attempts)
        finally:
            self._lists_still = False

    def _click(
        self,
        target: Any,
        button: str,
        click_count: int,
        modifiers: Sequence[str],
        position: Optional[Mapping[str, float]],
        force: bool,
        press: bool,
        timeout: Optional[float],
        attempts: Optional[int],
    ) -> Flow:
        host = self.host
        deadline = host.now() + timeout if timeout else math.inf
        self._lists_still = False
        for attempt in itertools.count():
            try:
                yield from self._part("into_view", target)
                plan = yield from self.measure(target)
                if plan is None:
                    raise Missed("element is not visible")
                if position is not None:
                    box, (left, top) = plan["box"], plan["borders"]
                    x, y = box["x"] + left + position["x"], box["y"] + top + position["y"]
                elif plan["region"] is None:
                    raise Missed(CUT_OFF if plan.get("cutOff") else "element is outside of the viewport or covered")
                else:
                    region = BoundingBox(**plan["region"])
                    x, y = yield from self._part("point", region, attempt)
                    if not force:
                        x, y = yield from self._aim(target, region, (x, y), attempt, press)
                yield from self._part("move", x, y)
                if not force:
                    at = self.cursor if self._placed else Vector(x, y)
                    reason = yield from self._part("reaches", target, at.x, at.y, press)
                    if reason:
                        raise Missed(reason)
                if press:
                    # Checked again at the press, where the cursor is then.
                    def at_press(x: float = x, y: float = y) -> Flow:
                        at = self.cursor if self._placed else Vector(x, y)
                        return (yield from self._part("reaches", target, at.x, at.y, True))

                    self._at_press = None if force else at_press
                    try:
                        yield from self.press(button, click_count, modifiers)
                    finally:
                        self._at_press = None
                return None
            except Missed:
                if (attempts is not None and attempt + 1 >= attempts) or host.now() >= deadline:
                    raise
                # Wait for the target to stop moving, then look again before aiming anew.
                yield from self._landed(target, None)
                yield from self._wait(retry_pause_ms(self.rng))

    def _aim(self, target: Any, region: BoundingBox, p: Tuple[float, float], attempt: int, press: bool) -> Flow:
        """The point to move to: ``p``, or, when the target is not on top at
        ``p`` (a caption or bar is drawn over that part of it), one in the part
        a person can see: the region is looked at in an ``AIM_GRID`` by
        ``AIM_GRID`` grid, and the point is chosen in the clear cell nearest
        ``p``. When no cell is clear, ``p``: the check once the cursor is
        there decides."""
        first = yield from self._part("reaches", target, p[0], p[1], press)
        # A disabled target is not on top anywhere else either.
        if not first or first == "element is not enabled":
            return p
        w, h = region.width / AIM_GRID, region.height / AIM_GRID
        best: Optional[BoundingBox] = None
        best_distance = math.inf
        for i in range(AIM_GRID):
            for j in range(AIM_GRID):
                cell = BoundingBox(region.x + i * w, region.y + j * h, w, h)
                cx, cy = cell.x + w / 2, cell.y + h / 2
                distance = math.hypot(cx - p[0], cy - p[1])
                if distance < best_distance:
                    reason = yield from self._part("reaches", target, cx, cy, press)
                    if not reason:
                        best, best_distance = cell, distance
        if best is None:
            return p
        q = yield from self._part("point", best, attempt + 1)
        # The cell's middle is clear; a point near its edge may not be.
        missed = yield from self._part("reaches", target, q[0], q[1], press)
        return (best.x + w / 2, best.y + h / 2) if missed else q

    # ---- default parts --------------------------------------------------------

    def _default_move(self, x: float, y: float) -> Flow:
        width, height = yield self.host.viewport()

        def settle(p: Vector) -> Vector:
            return Vector(min(max(_js_round(p.x), 0), width - 1), min(max(_js_round(p.y), 0), height - 1))

        end = settle(Vector(x, y))
        if self._placed and self.cursor == end:
            return None
        start = yield from self._here()
        points = move_with(
            start, end, self.rng,
            move_speed=self.move_speed,
            overshoot=should_overshoot(start, end, self.overshoot_threshold),
            settings=self.settings.overshoot,
            settle=settle,
        )
        steps = []
        last = self.cursor if self._placed else None
        for p in points:
            pos = settle(Vector(p.x, p.y))
            # Only macOS reports a mouse that has not left its pixel; elsewhere it sends nothing.
            if pos == last and self.os != "macos":
                continue
            steps.append(("move", pos.x, pos.y, p.t))
            last = pos
        return (yield from self.play(steps))

    def _default_press(self, button: str, click_count: int) -> Flow:
        host = self.host
        now = host.now()
        resting = self._moved_at < self._released_at
        since = now - self._released_at if resting else None
        planned = plan_click(self.rng, os=self.os, click_count=click_count, since_release_ms=since)
        yield from self._wait(planned["dwell_ms"] if resting else self._moved_at + planned["dwell_ms"] - now)
        # The target may have moved off the pointer while the hand rested.
        reason = (yield from self._at_press()) if self._at_press is not None else None
        if reason:
            raise Missed(reason)
        # A press continuing a run is the run's next click.
        first = 2 if since is not None and since < CLICK_RUN_MS else 1
        presses = planned["presses"]
        for i, (down, up) in enumerate(presses):
            if i:
                yield from self._wait(down - presses[i - 1][1])
            yield host.click(button, first + i, up - down if self.hold_ms is None else self.hold_ms)

    def _default_point(self, box: BoundingBox, attempt: int) -> Flow:
        here = yield from self._here()
        # Another attempt aims somewhere new, not again where the last one missed.
        p = plan_point(box, self.rng, start=here) if attempt == 0 else get_random_box_point(box, None, here, None, self.rng)
        return (p.x, p.y)

    def _default_reaches(self, target: Any, x: float, y: float, pressing: bool) -> Flow:
        offset = yield self.host.offset(target)
        if offset is None:
            return "element is not visible"
        # A press reaches the target's window through every frame around it: one
        # that cuts the point off, or is covered there, leaves it to what is behind.
        for frame in (yield from self._around(target)):
            reason = yield self.host.evaluate(frame["frame"], HIT_TEST_JS, {"x": x - frame["x"], "y": y - frame["y"], "pressing": False})
            if reason is not None:
                return reason
        return (yield self.host.evaluate(target, HIT_TEST_JS, {"x": x - offset[0], "y": y - offset[1], "pressing": pressing}))

    def _default_into_view(self, target: Any) -> Flow:
        probed = False
        closest = math.inf
        idle = 0
        wheeled: Optional[str] = None
        for _ in range(SCROLL_PASSES_MAX):
            plan = yield from self.measure(target)
            if plan is None or plan["inView"] or abs(plan["deltaY"]) < 1:
                return None
            # A pass that brought the target closer than ever is progress, and the probe is a person's first flick:
            # neither counts against the passes; the passes that did not bring it closer do.
            distance = abs(plan["deltaY"])
            if distance >= closest:
                idle += 1
                if idle >= self.scroll_passes:
                    return None
            closest = min(closest, distance)
            # Over the scroller the plan chose, so the wheel scrolls it.
            yield from self._part("move", plan["hoverX"], plan["hoverY"])
            # A scroller other than the one the last pass wheeled, which that scroll brought into view: the person
            # looks at it before turning the wheel over it. A wheel straight after the move would still go to the last
            # scroller (Firefox keeps a wheel transaction on it until the pointer has rested on the new one).
            window = plan.get("window")
            scroller = f"{'' if window is None else window}:{plan.get('scroller')}"
            if wheeled is not None and scroller != wheeled:
                yield from self._wait(retry_pause_ms(self.rng))
            wheeled = scroller
            probe = not probed and self.wheel_scale is None and abs(plan["deltaY"]) > WHEEL_PROBE["min_px"]
            probed = probed or probe
            self._wheel_sent = math.nan
            yield from self._part("wheel", 0, plan["deltaY"] * WHEEL_PROBE["share"] if probe else plan["deltaY"])
            yield from self._landed(target, plan["box"])
            wheel_only = plan.get("wheelOnly", False)
            if wheel_only:
                # A list that hides its overflow and did not scroll has no wheel handler: nothing scrolls it, and
                # it is not tried again for this click.
                after = yield from self.measure(target)
                if after is not None and after.get("wheelOnly") and after.get("offset") == plan.get("offset"):
                    self._lists_still = True
                    return None
            # The target moves up the page as the page scrolls down. A scroller
            # that ran out (no move left in the plan) may have cut the scroll short.
            # Read after every scroll, not only the first: a browser that stalls
            # mid-scroll looks landed with part of the scroll still to come, and a
            # scale read then is too high. Kept, at 2 or more it makes every later
            # scroll overshoot by more than it corrects, and the target never lands.
            # A scroll that ran into its scroller's limit moved what room there was,
            # whatever the wheel asked for: the scale is at most what it reads, so
            # it may lower the scale (one read at a stall swings the scroller from
            # limit to limit) and never raises or sets it. A page's own wheel
            # handler (a list that hides its overflow) scrolls by its own measure,
            # which says nothing of the wheel.
            if not wheel_only:
                after = yield from self.measure(target)
                moved = plan["box"]["y"] - after["box"]["y"] if after is not None else 0
                read = wheel_scale_from(self._wheel_sent, moved) if after is not None and abs(after["deltaY"]) >= 1 else None
                room = plan.get("room")
                at_limit = room is not None and abs(moved) >= room - 1
                if read is not None and (not at_limit or (self.wheel_scale is not None and read < self.wheel_scale)):
                    self.wheel_scale = read
            # The rest of a probe's scroll is still to come, so the next pass is measured afresh.
            if probe:
                closest = math.inf
        return None

    def _landed(self, target: Any, from_box: Optional[Dict[str, float]]) -> Flow:
        """Wait until the element stops moving, as a person waits for a scroll
        to land before aiming (``SETTLE_FRAMES``). ``from_box`` is its box, in
        page px, before the input that moves it; the frames around it are
        waited for too. Returns its box in page px, or None when it is gone."""
        offset = yield self.host.offset(target)
        if offset is None:
            return None
        dx, dy = offset
        start = None if from_box is None else {**from_box, "x": from_box["x"] - dx, "y": from_box["y"] - dy}
        box = yield self.host.evaluate(target, SETTLE_JS, {**SETTLE_FRAMES, "from": start})
        # A page function sees only its own window: a window around it that scrolls moves the frame it is in.
        frames = getattr(self.host, "frames", None)
        for frame in ((yield frames(target)) if frames is not None else None) or ():
            yield self.host.evaluate(frame, SETTLE_JS, {**SETTLE_FRAMES, "from": None})
        return None if box is None else {**box, "x": box["x"] + dx, "y": box["y"] + dy}

    def _wheel_spec(self) -> WheelSpec:
        """How the wheel turns for the scroll under way."""
        return WheelSpec(self.device, self.settings.scroll.wheel, self.speed_irregularity, self.speed_factor, self.wheel_scale or 1.0)

    def _wheel_step(self) -> float:
        """Page px the least wheel event moves: a notch, a line on macOS, or a trackpad's least delta."""
        wheel = self.settings.scroll.wheel
        if self.device == "mouse":
            unit = wheel.px_per_line if wheel.style == "macos" else wheel.px_per_notch
        else:
            unit = _MIN_TRACKPAD_DELTA
        return unit / (self.wheel_scale or 1)

    def _wheel_plan(self, dx: float, dy: float) -> Flow:
        """The wheel steps for a scroll of (``dx``, ``dy``) page px, with the wheel
        px they send. No event carries a screen: at most the viewport less a notch."""
        m = self.wheel_scale or 1
        width, height = yield self.host.viewport()
        wheel = self.settings.scroll.wheel
        unit = wheel.px_per_line if wheel.style == "macos" else wheel.px_per_notch
        spec = replace(self._wheel_spec(), max_delta=(width * m - unit, height * m - unit))
        steps = wheel_steps(dx * m, dy * m, self.rng, os=self.os, spec=spec)
        return steps, sum(step[2] for step in steps if step[0] == "wheel")

    def _default_wheel(self, dx: float, dy: float) -> Flow:
        steps, sent = yield from self._wheel_plan(dx, dy)
        yield from self.play(steps)
        self._wheel_sent = sent

    def _default_type(self, text: str) -> Flow:
        t = self.settings.typing
        steps = plan_type(text, self.rng, os=self.os, wpm=t.wpm, mistake_multiplier=t.mistake_multiplier, pauses=t.pauses)
        return (yield from self.play(_key_steps(steps)))

    def _default_key(self, key: str) -> Flow:
        t = self.settings.typing
        return (yield from self.play(_key_steps(plan_press(key, self.rng, os=self.os, wpm=t.wpm, pauses=t.pauses))))


__all__ = ["AIM_GRID", "Actions", "Host", "Missed", "PARTS", "SCROLL_PASSES", "SCROLL_PASSES_MAX", "SETTLE_FRAMES", "run_async", "run_sync", "validate_steps"]
