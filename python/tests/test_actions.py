"""The smart actions on a fake host with a virtual clock (mirror of ``js/test/actions.spec.ts``)."""
import pytest

from myuri import SCROLL_PASSES, SETTLE_FRAMES, WHEEL_SCALE_RANGE, Actions, Missed, make_rng
from myuri.actions import CUT_OFF, wheel_scale_from
from myuri.page_functions import FRAME_VIEW_JS, HIT_TEST_JS, SCROLL_PLAN_JS, SETTLE_JS

BOX = {"x": 100, "y": 400, "width": 120, "height": 40}
IN_VIEW = {"inView": True, "deltaY": 0, "hoverX": 0, "hoverY": 0, "isPage": True, "wheelOnly": False, "region": BOX, "box": BOX, "borders": [0, 0]}
BELOW = {**IN_VIEW, "inView": False, "deltaY": 900, "hoverX": 640, "hoverY": 360, "region": None}


class FakeHost:
    """Every call is recorded with the time it was made, each move takes
    ``latency`` ms, and the page answers from scripted queues (the last answer
    repeats)."""

    def __init__(self, plans=(IN_VIEW,), hits=(None,), latency=0):
        self.t = 0.0
        self.calls = []
        self.args = []
        # Every wait asked of the host's clock, in ms.
        self.sleeps = []
        self.plans, self.hits, self.latency = list(plans), list(hits), latency

    def settled(self):
        """Where the page leaves the element once it stops moving: the box of the plan it will measure next."""
        plan = self.plans[0]
        return None if plan is None else dict(plan["box"])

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
            hit = self._next(self.hits)
            self.calls.append(("hit_test", arg["x"], arg["y"], self.t))
            return hit(arg) if callable(hit) else hit
        if fn == SETTLE_JS:
            self.calls.append(("settle", self.t))
            return self.settled()
        raise AssertionError("unexpected page function")

    def offset(self, target):
        return None if target == "#gone" else (0, 0)

    def viewport(self):
        return (1280, 720)

    def now(self):
        return self.t

    def sleep(self, ms):
        self.sleeps.append(ms)
        self.t += ms

    def kinds(self):
        return [c[0] for c in self.calls]

    def inputs(self):
        """The input sent, without the page's answers."""
        return [k for k in self.kinds() if k not in ("settle", "hit_test")]


# The look-again pauses js/test/actions.spec.ts draws for seed 1.
JS_RETRY_PAUSES = [350, 246, 237]
# The looks before wheeling a list the page scroll brought into view, as js/test/actions.spec.ts draws them for seeds 1-3.
JS_LIST_LOOKS = [195, 242, 204]


def actions(host, seed=1, **options):
    return Actions(host, make_rng(seed), os="windows", **options)


def test_play_sends_each_step_at_its_time_and_a_late_step_delays_only_itself():
    host = FakeHost(latency=30)
    a = actions(host)
    a.run(a.play([("move", 1, 1, 0), ("move", 2, 2, 10), ("move", 3, 3, 100)]))
    assert host.calls == [("move", 1, 1, 0), ("move", 2, 2, 30), ("move", 3, 3, 100)]


def test_play_never_asks_for_a_wait_that_has_already_passed():
    # A real clock moves between two reads, and time.sleep refuses a negative
    # wait: here each read is 1 ms later, and the step is due 0.5 ms after the
    # read that finds it not yet due.
    class TickingHost(FakeHost):
        def now(self):
            self.t += 1
            return self.t

        def sleep(self, ms):
            if ms < 0:
                raise ValueError("sleep length must be non-negative")
            self.calls.append(("sleep", ms))
            self.t += ms

    host = TickingHost()
    a = actions(host)
    a.run(a.play([("move", 1, 1, 1.5)]))
    assert host.calls == [("sleep", 0.5), ("move", 1, 1, 3.5)]


def test_play_plays_nothing_when_a_step_is_bad():
    host = FakeHost()
    a = actions(host)
    with pytest.raises(ValueError, match="step 1 .*goes back in time"):
        a.run(a.play([("move", 1, 1, 5), ("move", 2, 2, 1)]))
    assert host.calls == []


def test_measure_is_from_a_frames_own_window_and_tells_the_plan_where_the_page_is():
    host = FakeHost()
    host.offset = lambda target: (200, 150)
    a = actions(host)
    a.moved(500, 400)
    plan = a.run(a.measure("#t"))
    assert host.args[0]["fromX"] == 300 and host.args[0]["fromY"] == 250
    assert host.args[0]["page"] == {"x": -200, "y": -150, "width": 1280, "height": 720}
    assert plan["box"] == {**BOX, "x": BOX["x"] + 200, "y": BOX["y"] + 150}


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


def test_click_waits_for_the_wheels_scroll_to_land_by_the_pages_frames_before_it_aims():
    host = FakeHost(plans=[BELOW, IN_VIEW])
    a = actions(host)
    a.run(a.click("#t"))
    kinds = host.kinds()
    wheel = len(kinds) - 1 - kinds[::-1].index("wheel")
    settle = kinds.index("settle")
    assert settle > wheel
    assert "move" in kinds[settle:]
    # The page is asked to watch the element from where it was, frame by frame; the host's clock is not.
    assert {**SETTLE_FRAMES, "from": BELOW["box"]} in host.args
    assert host.calls[settle][1] == host.calls[wheel][3]


def test_click_aims_at_the_part_of_the_target_that_is_on_top_not_where_a_caption_covers_it():
    def covered(at):
        return "<label> intercepts pointer events" if at["x"] < BOX["x"] + BOX["width"] / 2 else None

    for seed in range(1, 21):
        host = FakeHost(hits=[covered])
        a = actions(host, seed)
        a.run(a.click("#t", attempts=1))
        moves = [c for c in host.calls if c[0] == "move"]
        assert moves[-1][1] >= BOX["x"] + BOX["width"] / 2
        assert "click" in host.kinds()
        # The point was checked before the cursor went there.
        assert host.kinds().index("hit_test") < host.kinds().index("move")


def test_click_checks_the_target_again_just_before_the_press_and_aims_anew_when_it_moved_off_the_pointer():
    # On top at the aim, at the cursor, then gone from under it while the hand rested; then on top again.
    host = FakeHost(hits=[None, None, "<div> intercepts pointer events", None])
    a = actions(host, 4)
    a.run(a.click("#t"))
    kinds = host.kinds()
    assert kinds.count("click") == 1
    checks = [c for c in host.calls if c[0] == "hit_test"]
    # The press check came after the hand rested on the target, so later than the check at the cursor.
    assert checks[2][3] > checks[1][3]
    miss_at = [i for i, k in enumerate(kinds) if k == "hit_test"][2]
    assert kinds.index("settle", miss_at) > miss_at
    assert kinds.index("move", miss_at) > miss_at
    assert kinds.index("click") > kinds.index("move", miss_at)


def test_click_tries_a_miss_again_once_the_target_settles_and_a_drawn_pause_never_a_fixed_wait():
    pauses = set()
    for seed in range(1, 6):
        host = FakeHost(plans=[{**IN_VIEW, "region": None}])
        a = actions(host, seed)
        with pytest.raises(Missed):
            a.run(a.click("#t", attempts=4))
        assert host.kinds().count("settle") == 3
        pauses.update(host.sleeps)
        assert all(120 <= ms <= 900 for ms in host.sleeps)
    assert len(pauses) == 15


def test_click_pauses_like_the_js_package_for_a_seed():
    host = FakeHost(plans=[{**IN_VIEW, "region": None}])
    a = actions(host, 1)
    with pytest.raises(Missed):
        a.run(a.click("#t", attempts=4))
    assert host.sleeps == JS_RETRY_PAUSES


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
    assert 2000 <= host.t < 2000 + 900 + 1000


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

    def settled(self):
        return {**BOX, "y": self.top - self.scroll_y}

    def evaluate(self, target, fn, arg):
        if fn != SCROLL_PLAN_JS:
            return super().evaluate(target, fn, arg)
        at = self.settled()
        delta_y = at["y"] - 300
        return {**BELOW, "inView": abs(delta_y) < 60, "deltaY": delta_y, "box": at, "region": dict(at)}


class AbsorbingHost(ScrollingHost):
    """A tall frame that takes most of each gesture: the page moves at most ``cap`` px a gesture."""

    def __init__(self, cap, top):
        super().__init__(1, top)
        self.cap, self.gesture_from = cap, 0.0

    def wheel(self, dx, dy):
        FakeHost.wheel(self, dx, dy)
        self.scroll_y = max(self.gesture_from - self.cap, min(self.scroll_y + dy, self.gesture_from + self.cap))

    def settled(self):
        # A gesture ends when its scroll lands.
        self.gesture_from = self.scroll_y
        return super().settled()


class HiddenListHost(FakeHost):
    """A list that hides its overflow; ``handler`` says whether the page scrolls it by its wheel handler."""

    def __init__(self, handler):
        super().__init__()
        self.handler, self.scroll_top = handler, 0.0

    def wheel(self, dx, dy):
        super().wheel(dx, dy)
        if self.handler:
            self.scroll_top = min(self.scroll_top + dy, 180)

    def settled(self):
        # The 10th of ten 30 px rows in a 120 px list at y 100.
        return {"x": 100, "y": 370 - self.scroll_top, "width": 200, "height": 30}

    def evaluate(self, target, fn, arg):
        if fn != SCROLL_PLAN_JS:
            return super().evaluate(target, fn, arg)
        at = self.settled()
        shown = at["y"] >= 100 and at["y"] + at["height"] <= 220
        return {
            "inView": shown, "deltaY": 0 if shown else at["y"] - 190, "hoverX": 200, "hoverY": 160,
            "isPage": False, "wheelOnly": True, "offset": self.scroll_top, "region": dict(at) if shown else None, "box": at, "borders": [0, 0],
        }


def test_wheels_a_list_that_hides_its_overflow_until_its_10th_row_shows_then_clicks_it():
    host = HiddenListHost(True)
    a = actions(host, 2)
    a.run(a.click("#o10", attempts=1))
    assert host.scroll_top > 0
    assert "click" in host.kinds()
    # Wheel px a site's handler takes say nothing of the page's wheel.
    assert a.wheel_scale is None


def test_stops_wheeling_a_list_that_hides_its_overflow_and_has_no_wheel_handler():
    host = HiddenListHost(False)
    a = actions(host, 2)
    with pytest.raises(Missed, match="outside of the viewport or covered"):
        a.run(a.click("#o10", attempts=1))
    assert host.kinds().count("settle") == 1
    assert "click" not in host.kinds()


def test_keeps_scrolling_while_the_target_comes_closer_past_the_passes_that_would_stop_a_stuck_one():
    host = AbsorbingHost(400, 2600)
    a = actions(host, 5)
    # Calibrated by an earlier scroll, so each gesture asks for the whole distance.
    a.wheel_scale = 1
    a.run(a.click("#t", attempts=1))
    assert abs(host.scroll_y - (host.top - 300)) < 60
    assert host.kinds().count("settle") > SCROLL_PASSES + 1


def test_stops_after_the_passes_that_bring_the_target_no_closer():
    host = FakeHost(plans=[{**BELOW, "deltaY": 500}])
    a = actions(host, 1)
    with pytest.raises(Missed):
        a.run(a.click("#t", attempts=1))
    # A first flick probes the wheel; then SCROLL_PASSES passes, of which only the first brought it closer.
    assert host.kinds().count("settle") == SCROLL_PASSES + 1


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


CUT = {"x": 120, "y": 151, "width": 140, "height": 42}


class FramedHost(FakeHost):
    """A host whose target is two frames deep. The outer frame is at (100, 540)
    of the page and 150 px tall. The inner frame is at the top of the outer
    one's window, 250 px tall, and holds the target at y 151..193 of its
    window: past the outer frame's edge, though on the page (y 691..733 of
    900). Scrolling the outer frame's window, which is the inner frame
    element's, shows it."""

    def __init__(self):
        super().__init__()
        self.seen = []
        self.hit = {}
        self.views = {
            # The outer frame's window is the page's; the inner frame fills the outer one's window.
            "outer": {"box": {"x": 100, "y": 540, "width": 400, "height": 150}, "clip": {"x": 100, "y": 540, "width": 400, "height": 150}, "scrolls": True},
            "inner": {"box": {"x": 0, "y": 0, "width": 380, "height": 250}, "clip": {"x": 0, "y": 0, "width": 380, "height": 150}, "scrolls": True},
        }
        self.plan = {
            "#t": {**BELOW, "deltaY": 0},
            "inner": {**BELOW, "deltaY": 60, "hoverX": 200, "hoverY": 60},
            "outer": {**BELOW, "deltaY": 30},
        }

    def frames(self, target):
        return ["inner", "outer"] if target == "#t" else []

    def offset(self, target):
        return (100, 540)

    def viewport(self):
        return (1280, 900)

    def evaluate(self, target, fn, arg):
        self.seen.append((target, fn, arg))
        if fn == FRAME_VIEW_JS:
            return {k: dict(v) if isinstance(v, dict) else v for k, v in self.views[target].items()}
        if fn == HIT_TEST_JS:
            return self.hit.get(target)
        if fn == SETTLE_JS:
            return dict(CUT)
        return {**self.plan[target], "region": dict(BOX) if self.plan[target]["region"] else None, "box": dict(CUT)}

    def asked(self, fn, target=None):
        return [(t, arg) for t, f, arg in self.seen if f == fn and target in (None, t)]

    def plans_of(self, target):
        return [arg for _, arg in self.asked(SCROLL_PLAN_JS, target)]


def test_tells_each_plan_what_the_frames_around_its_window_show_of_it():
    host = FramedHost()
    a = actions(host)
    a.run(a.measure("#t"))
    assert host.asked(FRAME_VIEW_JS) == [
        ("outer", {"x": 0, "y": 0, "width": 1280, "height": 900}),
        ("inner", {"x": 0, "y": 0, "width": 400, "height": 150}),
    ]
    assert host.plans_of("#t")[0]["clip"] == {"x": 0, "y": 0, "width": 380, "height": 150}
    assert host.plans_of("inner")[0]["clip"] == {"x": 0, "y": 0, "width": 400, "height": 150}


def test_tells_a_plan_when_its_window_is_one_of_a_frame_that_a_wheel_does_not_scroll():
    host = FramedHost()
    host.views["outer"]["scrolls"] = False
    a = actions(host)
    a.run(a.measure("#t"))
    # The inner frame element is in the outer frame's window.
    assert host.plans_of("inner")[0]["still"] is True
    assert host.plans_of("#t")[0]["still"] is False


def test_takes_the_scroll_of_the_nearest_window_around_the_target_that_brings_it_into_view():
    host = FramedHost()
    a = actions(host)
    plan = a.run(a.measure("#t"))
    # The target's own window cannot scroll; the outer frame's, which holds the inner frame, can.
    assert (plan["inView"], plan["deltaY"], plan["hoverX"], plan["hoverY"]) == (False, 60, 300, 600)
    assert plan["box"] == {"x": 220, "y": 691, "width": 140, "height": 42}
    # The inner frame's plan is asked about the target, where it is in that frame's window.
    asked = host.plans_of("inner")[0]
    assert asked["part"] == CUT
    assert asked["page"] == {"x": -100, "y": -540, "width": 1280, "height": 900}
    assert host.plans_of("outer") == []


def test_does_not_scroll_the_page_for_what_a_frame_that_cannot_scroll_cuts_off():
    host = FramedHost()
    host.plan["inner"] = {**BELOW, "deltaY": 0}
    a = actions(host)
    plan = a.run(a.measure("#t"))
    # The page could scroll, but no scroll of it shows what the outer frame cuts off.
    assert (plan["inView"], plan["deltaY"], plan.get("cutOff")) == (False, 0, True)
    assert host.plans_of("outer") == []


def test_misses_a_target_no_wheel_brings_into_view_saying_why_with_no_input_sent():
    host = FramedHost()
    host.plan["inner"] = {**BELOW, "deltaY": 0}
    a = actions(host)
    with pytest.raises(Missed) as missed:
        a.run(a.click("#t", attempts=2))
    assert str(missed.value) == CUT_OFF
    # Only real input reaches a target: nothing was turned, moved or pressed.
    assert host.kinds() == []


def test_scrolls_the_page_for_a_target_the_frames_show_but_the_page_does_not():
    host = FramedHost()
    host.plan["inner"] = dict(IN_VIEW)
    # Both frames show the target (y 151..193 of the inner one); the page ends at y 900, above its edge margin.
    host.views["outer"] = {"box": {"x": 100, "y": 540, "width": 400, "height": 400}, "clip": {"x": 100, "y": 540, "width": 400, "height": 360}, "scrolls": True}
    host.views["inner"]["clip"]["height"] = 250
    a = actions(host)
    assert a.run(a.measure("#t"))["deltaY"] == 30
    asked = host.plans_of("outer")[0]
    assert asked["part"] == {"x": 220, "y": 691, "width": 140, "height": 42}
    assert asked["page"] == {"x": 0, "y": 0, "width": 1280, "height": 900}
    assert "clip" not in asked


def shown():
    """A FramedHost whose frames are tall enough to show the target."""
    host = FramedHost()
    host.views["outer"]["box"]["height"] = host.views["outer"]["clip"]["height"] = 300
    host.views["inner"]["clip"]["height"] = 250
    return host


def test_turns_no_wheel_for_a_target_in_columns_that_a_frame_does_not_show():
    # The inner frame's window could scroll, but what is around the frame leaves it no width.
    host = shown()
    host.views["inner"]["clip"]["width"] = 0
    host.plan["#t"] = {**BELOW, "deltaY": 80}
    a = actions(host)
    plan = a.run(a.measure("#t"))
    assert (plan["inView"], plan["deltaY"], plan.get("cutOff")) == (False, 0, True)
    assert host.plans_of("inner") == [] and host.plans_of("outer") == []
    with pytest.raises(Missed) as error:
        a.run(a.click("#t", attempts=2))
    assert str(error.value) == CUT_OFF
    assert host.kinds() == []


def test_does_not_say_a_frame_cuts_off_a_target_that_the_frames_show():
    # The frames show all of the target; it has no part to press for another reason (something covers it).
    host = shown()
    host.plan["inner"] = {**BELOW, "deltaY": 0}
    host.plan["outer"] = {**BELOW, "deltaY": 0}
    a = actions(host)
    plan = a.run(a.measure("#t"))
    assert (plan["inView"], plan["deltaY"], plan["region"]) == (False, 0, None)
    assert "cutOff" not in plan
    with pytest.raises(Missed) as error:
        a.run(a.click("#t", attempts=2))
    assert str(error.value) == "element is outside of the viewport or covered"


def test_wheels_in_the_window_around_the_frame_over_it():
    host = FramedHost()
    a = actions(host)
    a.run(a.into_view("#t"))
    wheel = host.kinds().index("wheel")
    assert [c for c in host.calls[:wheel] if c[0] == "move"][-1][1:3] == (300, 600)


def test_leaves_the_windows_around_the_target_alone_when_its_own_window_is_in_view_or_can_scroll():
    host = FramedHost()
    host.plan["#t"] = {**BELOW, "deltaY": 45}
    a = actions(host)
    assert a.run(a.measure("#t"))["deltaY"] == 45
    assert host.plans_of("inner") == []


def test_does_not_look_past_a_frame_that_cuts_the_target_off_whole():
    host = FramedHost()
    host.views["inner"] = {"box": {"x": 0, "y": 0, "width": 380, "height": 100}, "clip": {"x": 0, "y": 0, "width": 380, "height": 100}, "scrolls": True}
    a = actions(host)
    plan = a.run(a.measure("#t"))
    assert (plan["inView"], plan["deltaY"]) == (False, 0)
    assert host.plans_of("inner") == [] and host.plans_of("outer") == []


def test_misses_where_a_frame_around_the_target_does_not_take_the_press():
    host = FramedHost()
    host.plan["#t"] = dict(IN_VIEW)
    host.hit = {"outer": "<div> intercepts pointer events"}
    a = actions(host)
    with pytest.raises(Missed, match="^<div> intercepts pointer events$"):
        a.run(a.click("#t", attempts=1))
    assert "click" not in host.kinds()
    # Each frame is asked about the point where it is in the frame's own window, outermost first.
    _, x, y, _ = [c for c in host.calls if c[0] == "move"][-1]
    # The aim looked for a point the frames take before the cursor moved; none does, so the check at the cursor misses.
    assert all(t == "outer" for t, _ in host.asked(HIT_TEST_JS))
    assert host.asked(HIT_TEST_JS)[-1] == ("outer", {"x": x, "y": y, "pressing": False})
    host.hit = {"inner": "element is not at the point"}
    host.seen.clear()
    with pytest.raises(Missed, match="element is not at the point"):
        a.run(a.click("#t", attempts=1))
    _, x, y, _ = [c for c in host.calls if c[0] == "move"][-1]
    assert host.asked(HIT_TEST_JS)[-2:] == [
        ("outer", {"x": x, "y": y, "pressing": False}),
        ("inner", {"x": x - 100, "y": y - 540, "pressing": False}),
    ]


def test_presses_once_every_frame_and_the_target_take_the_point():
    host = FramedHost()
    host.plan["#t"] = dict(IN_VIEW)
    a = actions(host)
    a.run(a.click("#t"))
    assert host.kinds().count("click") == 1
    # At the aim, at the cursor and just before the press, each time through every frame to the target.
    assert [t for t, _ in host.asked(HIT_TEST_JS)] == ["outer", "inner", "#t"] * 3


def test_misses_a_target_in_the_page_that_no_wheel_brings_into_view_with_no_input_sent():
    # A box that hides its overflow leaves it out of reach.
    host = FakeHost(plans=[{**BELOW, "deltaY": 0}])
    a = actions(host)
    with pytest.raises(Missed, match="^element is outside of the viewport or covered$"):
        a.run(a.click("#t", attempts=2))
    assert host.inputs() == []


class EndingHost(ScrollingHost):
    """A page whose scroller ends at ``limit``, with the target still below:
    the plan says what room the scroller has."""

    def __init__(self, ratio, top, limit):
        super().__init__(ratio, top)
        self.limit = limit

    def wheel(self, dx, dy):
        super().wheel(dx, dy)
        self.scroll_y = min(self.scroll_y, self.limit)

    def evaluate(self, target, fn, arg):
        plan = super().evaluate(target, fn, arg)
        return {**plan, "room": self.limit - self.scroll_y} if fn == SCROLL_PLAN_JS else plan


def test_a_scroll_that_runs_into_its_scrollers_limit_gives_no_reading_of_the_wheel_scale():
    for seed in range(1, 11):
        # 350 px to go and 100 px of room: the scroll moves 100 px whatever the wheel sent.
        host = EndingHost(0.94, 650, 100)
        a = actions(host, seed)
        a.run(a.into_view("#t"))
        assert host.scroll_y == 100
        # Read from that scroll, the scale is some 3 wheel px a page px, and every later scroll is three times too long.
        assert a.wheel_scale is None


def test_reads_the_scale_from_a_scroll_that_stops_short_of_the_limit():
    host = EndingHost(0.94, 2200, 5000)
    a = actions(host, 3)
    a.run(a.into_view("#t"))
    assert abs(a.wheel_scale - 1 / 0.94) < 0.05


class StallingHost(ScrollingHost):
    """A page that stalls once, as a busy browser does: from its ``head``-th
    wheel it takes no wheel for ``stall_ms``, then all of them at once. In
    between it looks landed, with most of the scroll still to come."""

    def __init__(self, ratio, top, head, stall_ms=300, limit=None):
        super().__init__(ratio, top)
        self.head, self.stall_ms, self.limit = head, stall_ms, limit
        self.frozen_until, self.late, self.seen = None, 0.0, 0

    def _thaw(self):
        if self.frozen_until is not None and self.t >= self.frozen_until:
            self.scroll_y += self.late
            self.late = 0.0
        if self.limit is not None:
            self.scroll_y = min(max(self.scroll_y, 0.0), self.limit)

    def wheel(self, dx, dy):
        self._thaw()
        self.seen += 1
        if self.seen == self.head:
            self.frozen_until = self.t + self.stall_ms
        if self.frozen_until is not None and self.t < self.frozen_until:
            self.calls.append(("wheel", dx, dy, self.t))
            self.late += dy * self.ratio
        else:
            super().wheel(dx, dy)
        self._thaw()

    def evaluate(self, target, fn, arg):
        self._thaw()
        plan = super().evaluate(target, fn, arg)
        if fn != SCROLL_PLAN_JS or self.limit is None:
            return plan
        return {**plan, "room": self.limit - self.scroll_y if plan["deltaY"] > 0 else self.scroll_y}


def test_does_not_keep_the_scale_read_while_part_of_the_scroll_was_still_to_come():
    for seed in range(1, 11):
        # 350 px to go, and the page takes only the first two wheels before it stalls.
        host = StallingHost(0.94, 650, 3)
        a = actions(host, seed)
        a.scroll_passes = 8
        a.run(a.into_view("#t"))
        goal = host.top - 300
        # Read at the stall alone, the scale is 2 or more, and each scroll then overshoots by more than it corrects.
        assert abs(host.scroll_y - goal) < 60
        assert abs(a.wheel_scale - 1 / 0.94) < 0.05


def test_comes_back_from_that_scale_in_a_scroller_it_throws_from_limit_to_limit():
    for seed in range(1, 11):
        # The scroller ends 250 px past the goal: with the scale read at the stall, each scroll runs into a limit.
        host = StallingHost(0.94, 650, 3, 300, 600)
        a = actions(host, seed)
        a.scroll_passes = 8
        a.run(a.into_view("#t"))
        assert abs(host.scroll_y - (host.top - 300)) < 60


def test_a_wheel_on_a_small_screen_never_scrolls_a_screen_in_one_event():
    class ShortHost(FakeHost):
        """A short window: 300 px high."""

        def viewport(self):
            return (1280, 300)

    def wheel_events(host, seed):
        a = actions(host, seed, settings={"scroll": {"device": "mouse"}})
        # A page that moves 50 px a notch gets flicks of twice the notches, many of them in one frame.
        a.wheel_scale = 2
        a.run(a.wheel(0, 3400))
        return [c[2] for c in host.calls if c[0] == "wheel"]

    merged = 0
    for seed in range(30):
        sent = wheel_events(ShortHost(), seed)
        assert sum(sent) == 6800
        # In page px, each event moves less than the 300 px screen, by at least a notch.
        assert all(d / 2 <= 300 - 100 / 2 for d in sent)
        merged += sum(1 for d in wheel_events(FakeHost(), seed) if d / 2 > 300)
    # Without the limit, some events would scroll more than the screen.
    assert merged > 0


def _look_before_list_wheel(seed):
    """ms from the end of the move onto the list to its first wheel, after the page brought it into view."""
    page = {**BELOW, "deltaY": 300, "scroller": "page"}
    lst = {**BELOW, "deltaY": 200, "isPage": False, "hoverX": 500, "hoverY": 200, "scroller": "0/1/2"}
    # Each pass measures twice: to plan, and after the scroll.
    host = FakeHost(plans=[page, page, lst, lst, IN_VIEW])
    a = actions(host, seed)
    a.run(a.click("#t", attempts=1))
    to_list = next(i for i, c in enumerate(host.calls) if c[0] == "move" and c[1] == 500 and c[2] == 200)
    wheels = [i for i, c in enumerate(host.calls) if c[0] == "wheel"]
    assert any(i < to_list for i in wheels)
    first_to_list = next(i for i in wheels if i > to_list)
    move_end = [c for c in host.calls[:first_to_list] if c[0] == "move"][-1][3]
    return host.calls[first_to_list][3] - move_end


def test_looks_at_a_list_the_page_scroll_brought_into_view_before_wheeling_it_for_a_drawn_time():
    # Firefox sends a wheel straight after the move to the page still (applicantpro's State / Province menu).
    looks = [_look_before_list_wheel(seed) for seed in (1, 2, 3)]
    assert all(look >= 120 for look in looks)
    assert len(set(looks)) == len(looks)
    assert [round(look) for look in looks] == JS_LIST_LOOKS


def test_wheels_the_same_scroller_again_without_a_pause():
    page = {**BELOW, "deltaY": 300, "scroller": "page"}
    nudged = {**page, "hoverX": 641}
    host = FakeHost(plans=[page, page, nudged, nudged, IN_VIEW])
    a = actions(host, 1)
    a.wheel_scale = 1
    a.run(a.click("#t", attempts=1))
    second = next(i for i, c in enumerate(host.calls) if c[0] == "move" and c[1] == 641)
    wheel = next(i for i, c in enumerate(host.calls) if i > second and c[0] == "wheel")
    move_end = [c for c in host.calls[:wheel] if c[0] == "move"][-1][3]
    # No look: the wheel follows the move as soon as before (a look is at least 120 ms).
    assert host.calls[wheel][3] - move_end < 20
