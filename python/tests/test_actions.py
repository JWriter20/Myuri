"""The smart actions on a fake host with a virtual clock (mirror of ``js/test/actions.spec.ts``)."""
import pytest

from myuri import RETRY_MS, WHEEL_SCALE_RANGE, Actions, Missed, make_rng
from myuri.actions import wheel_scale_from
from myuri.page_functions import FRAMES_JS, HIT_TEST_JS, SCROLL_PLAN_JS

BOX = {"x": 100, "y": 400, "width": 120, "height": 40}
IN_VIEW = {"inView": True, "deltaY": 0, "hoverX": 0, "hoverY": 0, "isPage": True, "region": BOX, "box": BOX, "borders": [0, 0]}
BELOW = {**IN_VIEW, "inView": False, "deltaY": 900, "hoverX": 640, "hoverY": 360, "region": None}
FRAME_MS = 1000 / 60


class FakeHost:
    """Every call is recorded with the time it was made, each move takes
    ``latency`` ms, and the page answers from scripted queues (the last answer
    repeats)."""

    def __init__(self, plans=(IN_VIEW,), hits=(None,), latency=0):
        self.t = 0.0
        self.calls = []
        self.args = []
        self.plans, self.hits, self.latency = list(plans), list(hits), latency

    @staticmethod
    def _next(queue):
        return queue.pop(0) if len(queue) > 1 else queue[0]

    def move(self, x, y):
        self.calls.append(("move", x, y, self.t))
        self.t += self.latency

    def click(self, button, click_count, hold_ms):
        self.calls.append(("click", button, click_count, self.t))
        self.t += hold_ms

    def down(self, button):
        self.calls.append(("down", button, self.t))

    def up(self, button):
        self.calls.append(("up", button, self.t))

    def wheel(self, dx, dy):
        self.calls.append(("wheel", dx, dy, self.t))

    def key_down(self, key):
        self.calls.append(("key_down", key, self.t))

    def key_up(self, key):
        self.calls.append(("key_up", key, self.t))

    def insert_text(self, text):
        self.calls.append(("insert_text", text, self.t))

    def evaluate(self, target, fn, arg):
        self.args.append(arg)
        if fn == SCROLL_PLAN_JS:
            plan = self._next(self.plans)
            return None if plan is None else {k: dict(v) if isinstance(v, dict) else v for k, v in plan.items()}
        if fn == HIT_TEST_JS:
            return self._next(self.hits)
        if fn == FRAMES_JS:
            self.t += arg["frames"] * FRAME_MS
            return True
        raise AssertionError("unexpected page function")

    def offset(self, target):
        return None if target == "#gone" else (0, 0)

    def viewport(self):
        return (1280, 720)

    def now(self):
        return self.t

    def sleep(self, ms):
        self.t += ms

    def kinds(self):
        return [c[0] for c in self.calls]


def actions(host, seed=1, **options):
    return Actions(host, make_rng(seed), os="windows", **options)


def test_play_sends_each_step_at_its_time_and_a_late_step_delays_only_itself():
    host = FakeHost(latency=30)
    a = actions(host)
    a.run(a.play([("move", 1, 1, 0), ("move", 2, 2, 10), ("move", 3, 3, 100)]))
    assert host.calls == [("move", 1, 1, 0), ("move", 2, 2, 30), ("move", 3, 3, 100)]


def test_play_plays_nothing_when_a_step_is_bad():
    host = FakeHost()
    a = actions(host)
    with pytest.raises(ValueError, match="step 1 .*goes back in time"):
        a.run(a.play([("move", 1, 1, 5), ("move", 2, 2, 1)]))
    assert host.calls == []


def test_click_wheels_into_view_then_moves_onto_it_and_clicks_once():
    host = FakeHost(plans=[BELOW, IN_VIEW])
    a = actions(host)
    a.run(a.click("#t"))
    kinds = host.kinds()
    assert "wheel" in kinds
    assert kinds.count("click") == 1
    _, x, y, _ = [c for c in host.calls if c[0] == "move"][-1]
    assert BOX["x"] <= x <= BOX["x"] + BOX["width"]
    assert BOX["y"] <= y <= BOX["y"] + BOX["height"]


def test_click_waits_for_the_wheels_scroll_to_land_before_it_aims():
    landing = [{**IN_VIEW, "region": {**BOX, "y": y}, "box": {**BOX, "y": y}} for y in (700, 550)]
    host = FakeHost(plans=[BELOW, *landing, IN_VIEW])
    a = actions(host)
    a.run(a.click("#t"))
    assert host.kinds().count("click") == 1
    _, x, y, _ = [c for c in host.calls if c[0] == "move"][-1]
    assert BOX["x"] <= x <= BOX["x"] + BOX["width"]
    assert BOX["y"] <= y <= BOX["y"] + BOX["height"]


class HoldingPage(FakeHost):
    """A page that scrolls on its animation frames, ``speed`` px a frame toward
    where its wheel events sent it, as a smooth scroll does. ``after`` frames
    after a wheel event the scroll holds still for ``hold`` ms, with its frames
    running (a scroll that starts late) or stalled (a busy machine)."""

    def __init__(self, speed, after, hold, frames_run):
        super().__init__()
        self.speed, self.after, self.hold, self.frames_run = speed, after, hold, frames_run
        self.y = self.goal = 760.0  # below the viewport; the scroll plan puts it at 400
        self.frame = 0.0
        self.held = (-1.0, -1.0)

    def _holding(self, t):
        return self.held[0] <= t < self.held[1]

    def _run_frames(self):
        while self.frame + FRAME_MS <= self.t:
            self.frame += FRAME_MS
            if not self._holding(self.frame):
                self.y = max(self.goal, self.y - self.speed)

    def wheel(self, dx, dy):
        super().wheel(dx, dy)
        self._run_frames()
        self.goal -= dy
        self.held = (self.t + self.after * FRAME_MS, self.t + self.after * FRAME_MS + self.hold)

    def evaluate(self, target, fn, arg):
        self._run_frames()
        if fn == FRAMES_JS:
            ran, frame, end = 0, self.frame, self.t + arg["ms"]
            while ran < arg["frames"]:
                frame += FRAME_MS
                if frame > end:
                    self.t = end
                    return False
                ran += self.frames_run or not self._holding(frame)
            self.t = frame
            return True
        box = {"x": 100, "y": self.y, "width": 120, "height": 40}
        if fn == SCROLL_PLAN_JS:
            return {"inView": 20 <= self.y <= 660, "deltaY": self.y - 400, "hoverX": 640, "hoverY": 360,
                    "isPage": True, "region": box, "box": box, "borders": [0, 0]}
        if fn == HIT_TEST_JS:
            inside = 100 <= arg["x"] <= 220 and self.y <= arg["y"] <= self.y + 40
            return None if inside else "element is not at the point"
        raise AssertionError("unexpected page function")


@pytest.mark.parametrize("device, speed, after, hold, frames_run", [
    # Frames stall mid-scroll for 200 ms, with 200 px still to go.
    ("trackpad", 12, 2, 200, False),
    # The last notch's scroll starts five frames late, on a page at rest.
    ("mouse", 40, 0, 5 * FRAME_MS, True),
])
def test_click_aims_only_once_the_scroll_has_held_still_for_frames(device, speed, after, hold, frames_run):
    aimed_at = []

    def point(host, box, attempt, *, default, rng, play):
        aimed_at.append(box.y)
        return default()

    host = HoldingPage(speed, after, hold, frames_run)
    a = actions(host, device=device, parts={"point": point})
    a.run(a.click("#t"))
    assert aimed_at == [host.goal]


def test_click_tries_a_miss_again_after_a_wait():
    host = FakeHost(hits=["<div> intercepts pointer events", None])
    a = actions(host)
    a.run(a.click("#t"))
    assert host.kinds().count("click") == 1


def test_click_raises_the_reason_once_its_attempts_are_spent():
    host = FakeHost(hits=["<div> intercepts pointer events"])
    a = actions(host)
    with pytest.raises(Missed, match="^<div> intercepts pointer events$"):
        a.run(a.click("#t", attempts=2))
    assert "click" not in host.kinds()


def test_click_stops_trying_at_the_timeout():
    host = FakeHost(hits=["<div> intercepts pointer events"])
    a = actions(host)
    with pytest.raises(Missed):
        a.run(a.click("#t", timeout=2000))
    assert 2000 <= host.t < 2000 + max(RETRY_MS) + 1000


def test_click_does_not_count_an_element_that_is_gone_as_reached():
    a = actions(FakeHost())
    with pytest.raises(Missed, match="element is not visible"):
        a.run(a.click("#gone", attempts=1))


def test_click_is_deterministic_for_a_seed():
    first, second = FakeHost(plans=[BELOW, IN_VIEW]), FakeHost(plans=[BELOW, IN_VIEW])
    for host in (first, second):
        a = actions(host, 9)
        a.run(a.click("#t"))
    assert first.calls == second.calls


def test_a_part_replaces_myuris_and_can_call_it_through_default():
    host = FakeHost()
    seen = []

    def move(host, x, y, *, default, rng, play):
        seen.append((x, y))
        return default()

    a = actions(host, parts={"move": move})
    a.run(a.click("#t"))
    assert len(seen) == 1
    _, x, y, _ = [c for c in host.calls if c[0] == "move"][-1]
    assert (x, y) == tuple(round(v) for v in seen[0])


def test_a_scroll_part_is_the_scroll_the_click_uses():
    host = FakeHost(plans=[BELOW, IN_VIEW])
    scrolled = []

    def into_view(_host, target, *, default, rng, play):
        # This scroll part brings the element straight into view.
        scrolled.append(target)
        host.plans.pop(0)

    a = actions(host, parts={"into_view": into_view})
    a.run(a.click("#t"))
    assert scrolled == ["#t"]
    assert "wheel" not in host.kinds()


def test_point_and_reaches_decide_where_to_press_and_whether_it_lands():
    host = FakeHost(hits=["would miss"])
    a = actions(host, parts={
        "point": lambda *_, **__: (130, 410),
        "reaches": lambda *_, **__: None,
    })
    a.run(a.click("#t"))
    assert [c for c in host.calls if c[0] == "move"][-1][1:3] == (130, 410)
    assert "click" in host.kinds()


def test_names_the_parts_when_one_is_unknown():
    with pytest.raises(TypeError, match="'scroll' is not a part; the parts are move, press"):
        actions(FakeHost(), parts={"scroll": lambda *_, **__: None})


def _elapsed(settings, act):
    total = 0.0
    for seed in range(20):
        host = FakeHost()
        a = actions(host, seed, settings=settings)
        a.moved(10, 20)
        a.run(act(a))
        total += host.t
    return total / 20


def test_moves_scrolls_and_types_at_the_speeds_in_settings():
    move = lambda a: a.move(800, 450)  # noqa: E731
    assert _elapsed({"mouse": {"speed_factor": 2}}, move) / _elapsed({}, move) == pytest.approx(0.5, abs=0.05)
    wheel = lambda a: a.wheel(0, 900)  # noqa: E731
    assert _elapsed({"scroll": {"speed_factor": 2}}, wheel) == pytest.approx(_elapsed({}, wheel) / 2)
    type_ = lambda a: a.type("The quick brown fox jumps over the lazy dog.")  # noqa: E731
    assert _elapsed({"typing": {"pauses": {"rate": 0}}}, type_) < _elapsed({}, type_)


def test_scrolls_the_element_to_settings_scroll_finish_position():
    host = FakeHost(plans=[BELOW, IN_VIEW])
    a = actions(host, settings={"scroll": {"finish_position": 0.2}})
    a.run(a.click("#t"))
    assert any(arg and arg.get("finishPosition") == 0.2 for arg in host.args)


class ScrollingHost(FakeHost):
    """A page that scrolls ``ratio`` px for each wheel px, as Camoufox moves
    132 px for a 100 px notch: the target sits at ``top`` in the document and
    wants to be 300 px down the viewport."""

    def __init__(self, ratio, top=2200):
        super().__init__()
        self.ratio, self.top, self.scroll_y, self.peak = ratio, top, 0.0, 0.0

    def wheel(self, dx, dy):
        super().wheel(dx, dy)
        self.scroll_y += dy * self.ratio
        self.peak = max(self.peak, self.scroll_y)

    def evaluate(self, target, fn, arg):
        if fn != SCROLL_PLAN_JS:
            return super().evaluate(target, fn, arg)
        at = {**BOX, "y": self.top - self.scroll_y}
        delta_y = at["y"] - 300
        return {**BELOW, "inView": abs(delta_y) < 60, "deltaY": delta_y, "box": at, "region": dict(at)}


def test_wheel_scale_from_reads_the_wheel_px_a_page_px_takes():
    assert wheel_scale_from(700, 924) == 0.76
    assert wheel_scale_from(100, 1000) == WHEEL_SCALE_RANGE[0]
    assert wheel_scale_from(1000, 100) == WHEEL_SCALE_RANGE[1]
    assert wheel_scale_from(700, -924) is None
    assert wheel_scale_from(700, 0) is None
    assert wheel_scale_from(float("nan"), 924) is None


def test_probes_a_long_scroll_then_lands_without_overshooting_a_fast_page():
    for seed in range(1, 11):
        host = ScrollingHost(1.32)
        a = actions(host, seed)
        a.run(a.click("#t"))
        assert a.wheel_scale == pytest.approx(1 / 1.32, abs=0.05)
        goal = host.top - 300
        assert abs(host.scroll_y - goal) < 60
        assert host.peak - goal < 60


def test_keeps_the_scale_it_read_for_later_scrolls():
    host = ScrollingHost(1.32)
    a = actions(host, 3)
    a.run(a.click("#t"))
    scale = a.wheel_scale
    host.calls.clear()
    a.run(a.wheel(0, 1000))
    sent = sum(c[2] for c in host.calls if c[0] == "wheel")
    assert a.wheel_scale == scale
    assert abs(sent * 1.32 - 1000) < 140
