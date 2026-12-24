"""Mouse-wheel scrolling: the counterpart of the trackpad model in ``scroll_model``.

Python mirror of ``js/src/motion/wheel-model.ts`` (the source of truth; the
draw order is identical, so a seed gives the same wheel in both languages).

A trackpad reports a stream of small pixel deltas. A mouse wheel turns in
notches: the finger flicks the wheel through some notches (a stroke), lifts,
re-grips and flicks again. Two styles:

- ``notched`` (Windows, Linux): one event a notch, each ``px_per_notch``
  (default 100; ``stroke_scale`` fits a flick's notches to a page that moves
  more or less than that a notch, so a stroke covers a recorded one's px). The page
  takes a fast flick's notches one display frame at a time, so the notches that
  land in one 60 Hz frame arrive as one event of 2-4 notches.
- ``macos``: macOS reports the wheel in 20 ms frames and accelerates a fast
  roll. A stroke starts at one line a frame and climbs to ~10, ``px_per_line``
  (default 16) each.

``notched`` is fitted from a notched USB mouse on Windows and ``macos`` from
one on macOS, both in Firefox; see the TypeScript module for the fits.
"""

from __future__ import annotations

import math
from typing import Callable, List, Optional

from ..rng import gaussian
from .scroll_model import ScrollEvent

Rng = Callable[[], float]

STROKE_MU = 5.215
STROKE_SD = 0.552
STROKE_MIN_MS = 60
STROKE_MAX_MS = 450
REGRIP_MU = 4.952
REGRIP_SD = 0.563
REGRIP_MIN_MS = 50
REGRIP_MAX_MS = 600
LONE_NOTCH_PROBABILITY = 0.33

NOTCHES_MU = 2.079
NOTCHES_SD = 0.342
FLICK_MU = 4.828
FLICK_SD = 0.352
FLICK_REGRIP_MU = 4.828
FLICK_REGRIP_SD = 0.727
FRAME_MS = 1000 / 60
NOTCH_MAX_MS = 2 * FRAME_MS
NUDGE_MAX_NOTCHES = 7
NUDGE_MU = math.log(2)
NUDGE_SD = 0.54
NUDGE_REGRIP_MU = 4.258
NUDGE_REGRIP_SD = 0.446

MAC_FRAME_MS = 20
MAC_DROPPED_FRAME_PROBABILITY = 0.1
MAC_PEAK_MEAN = 10
MAC_PEAK_SD = 1.6
MAC_PEAK_MIN = 6
MAC_PEAK_MAX = 13
MAC_CARRY_MS = 150
MAC_CARRY_DROP_PROBABILITY = 0.45


def _js_round(x: float) -> int:
    return math.floor(x + 0.5)


def _sign(x: float) -> int:
    return (x > 0) - (x < 0)


def _clamp(x: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, x))


def _lognormal(rng: Rng, mu: float, sd: float) -> float:
    return math.exp(gaussian(rng, mu, sd))


def _max_units(max_delta: Optional[float], unit: int) -> float:
    """How many of ``unit`` px one event may carry under ``max_delta`` px: at least one."""
    return math.inf if max_delta is None else max(1, math.floor(max_delta / unit))


def _cap_frames(frames: List[List[int]], most: float) -> List[List[int]]:
    """Frames that carry at most ``most`` notches each: a frame's notches past
    it go in the frames after it, merged with any that land there. A host that
    falls behind merges a fast flick's notches into one event; a wheel never
    jumps a screen at once, so they are spread over frames as they came."""
    if all(notches <= most for _, notches in frames):
        return frames
    out: List[List[int]] = []
    carry = 0
    at = -math.inf
    for frame, notches in frames:
        while carry > 0 and at + 1 < frame:
            at += 1
            take = int(min(carry, most))
            out.append([int(at), take])
            carry -= take
        total = notches + carry
        take = int(min(total, most))
        out.append([frame, take])
        carry = total - take
        at = frame
    while carry > 0:
        at += 1
        take = int(min(carry, most))
        out.append([int(at), take])
        carry -= take
    return out


def _notched_path(target: float, rng: Rng, px_per_notch: int, stroke_scale: float, max_delta: Optional[float] = None) -> List[ScrollEvent]:
    sign = _sign(target)
    left = max(1, _js_round(abs(target) / px_per_notch))
    # Each event's [frame, notch count]; the notches of one frame are one event.
    frames: List[List[int]] = []
    start = 0.0
    nudged = left <= NUDGE_MAX_NOTCHES
    while left > 0:
        if nudged:
            size = _lognormal(rng, NUDGE_MU, NUDGE_SD) if frames else 1
        else:
            size = _lognormal(rng, NOTCHES_MU, NOTCHES_SD) * stroke_scale
        n = min(left, max(1, _js_round(size)))
        duration = min(n * NOTCH_MAX_MS, _clamp(_lognormal(rng, FLICK_MU, FLICK_SD), STROKE_MIN_MS, STROKE_MAX_MS))
        mu, sd = (NUDGE_REGRIP_MU, NUDGE_REGRIP_SD) if nudged else (FLICK_REGRIP_MU, FLICK_REGRIP_SD)
        regrip = _clamp(_lognormal(rng, mu, sd), REGRIP_MIN_MS, REGRIP_MAX_MS)
        last = start
        for i in range(n):
            last = start + duration * (1 - math.sqrt(1 - (i + 0.5) / n))
            frame = _js_round(last / FRAME_MS)
            if frames and frames[-1][0] == frame:
                frames[-1][1] += 1
            else:
                frames.append([frame, 1])
        left -= n
        start = last + regrip

    capped = _cap_frames(frames, _max_units(max_delta, px_per_notch))
    # The last event waits out the final re-grip (at least a frame, when notches spilled past it).
    end = max(start, (capped[-1][0] + 1) * FRAME_MS)

    def at(i: int) -> int:
        return _js_round(capped[i][0] * FRAME_MS if i < len(capped) else end)

    return [ScrollEvent(delta_time=at(i + 1) - at(i), delta_y=sign * notches * px_per_notch) for i, (_, notches) in enumerate(capped)]


def _mac_path(target: float, rng: Rng, px_per_line: int, max_delta: Optional[float] = None) -> List[ScrollEvent]:
    sign = _sign(target)
    most = _max_units(max_delta, px_per_line)
    left = max(1, _js_round(abs(target) / px_per_line))
    events: List[ScrollEvent] = []
    lines = 0
    while left > 0:
        if rng() < LONE_NOTCH_PROBABILITY:
            frames = 1
        else:
            duration = _clamp(_lognormal(rng, STROKE_MU, STROKE_SD), STROKE_MIN_MS, STROKE_MAX_MS)
            frames = max(2, _js_round(duration / MAC_FRAME_MS))
        # A stroke after a short re-grip goes on at the speed macOS kept.
        lines = max(1, lines - (1 if rng() < MAC_CARRY_DROP_PROBABILITY else 0)) if lines > 0 else 1
        peak = max(lines, _js_round(_clamp(gaussian(rng, MAC_PEAK_MEAN, MAC_PEAK_SD), MAC_PEAK_MIN, MAC_PEAK_MAX)))
        f = 0
        while f < frames and left > 0:
            if f > 0:
                step = 5 if rng() < 0.2 else 1 + math.floor(rng() * 3)
                lines = min(peak, lines + step)
            # Lines past ``most`` are left for the frames and strokes after.
            sent = int(min(lines, left, most))
            left -= sent
            last = f + 1 == frames or left == 0
            if last:
                gap = _clamp(_lognormal(rng, REGRIP_MU, REGRIP_SD), REGRIP_MIN_MS, REGRIP_MAX_MS)
            else:
                gap = 2 * MAC_FRAME_MS if rng() < MAC_DROPPED_FRAME_PROBABILITY else MAC_FRAME_MS
            gap = _js_round(gap)
            events.append(ScrollEvent(delta_time=gap, delta_y=sign * sent * px_per_line))
            if last and gap > MAC_CARRY_MS:
                lines = 0
            f += 1
    return events


def generate_wheel_path(
    desired_d: float,
    rng: Rng,
    style: str = "notched",
    px_per_notch: int = 100,
    px_per_line: int = 16,
    stroke_scale: float = 1.0,
    max_delta: Optional[float] = None,
) -> List[ScrollEvent]:
    """Plan a mouse-wheel scroll of about ``desired_d`` px.

    A wheel moves in whole notches (or lines), so the sum is the nearest whole
    number of them, at least one; read it back from the events. Each event's
    ``delta_time`` is the wait after it. A request that rounds to 0 px
    returns [].

    ``stroke_scale`` scales the notches of a ``notched`` flick so a flick
    covers as many page px as a recorded one when a notch moves the page more
    or less than ``px_per_notch``: pass the wheel px a page px takes (0.76
    where a 100 px notch moves the page 132 px).

    ``max_delta`` is the most wheel px one event may carry, as a screen less a
    notch: no event scrolls a whole screen. Notches (or lines) past it go in
    the next frames, so the scroll's sum is the same. Default: no limit.
    """
    if _js_round(desired_d) == 0:
        return []
    if style == "macos":
        return _mac_path(desired_d, rng, px_per_line, max_delta)
    return _notched_path(desired_d, rng, px_per_notch, stroke_scale, max_delta)


__all__ = ["generate_wheel_path"]
