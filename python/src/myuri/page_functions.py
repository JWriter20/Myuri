"""The functions the smart actions run in the page (``actions.py``).

The JS package is their source (``js/src/page-functions.ts`` and
``js/src/scroll-plan.ts``): ``js/scripts/page-functions.mjs`` writes
``page_functions.json`` from its build, and a JS test fails when the file is
out of date. Coordinates are in the viewport of the window that runs them.

- ``SCROLL_PLAN_JS``: ``(el, {finishPosition, pad, edge, fromX, fromY, page, clip, part, still, step})`` ->
  the scroll plan, or None when the element is not visible. For a plan run in
  a frame, ``page`` is the page's viewport ``{x, y, width, height}`` in that
  window, ``clip`` the part of the window that shows and ``still`` whether a
  wheel leaves the window unscrolled; ``part`` is the part of the element to
  bring into view, in place of its box; ``step`` the page px the least wheel
  event moves, by which a scroller showing a thin strip of itself is scrolled
  into view first.
- ``HIT_TEST_JS``: ``(el, {x, y, pressing} | None)`` -> why a press at the point
  (the element's middle for None) would miss the element, or None.
- ``FRAME_VIEW_JS``: ``(frame, shown | None) -> {box, clip, scrolls}``: the
  viewport of a frame element's window, the part of it that shows (cut to
  ``shown``, the part of the running window that shows, when given), and
  whether a wheel scrolls it.
- ``RESOLVE_SELECTOR_JS``: ``(selector) -> element | None``.
- ``BOX_JS``: ``(el) ->`` its border box in that window's viewport, or None
  when it has no size.
- ``FOCUSED_FIELD_JS``: ``() ->`` the focused text field's state, or None.
- ``FIELD_TEXT_JS``: ``() ->`` the focused text field's text; None when no
  text field has the focus (or it is in a closed shadow root); ``{"frame": True}``
  when the focus is in a frame of another origin, which this document cannot
  enter (the Playwright driver's ``field_text`` reads that frame's own
  document; the default ``Driver.field_text`` gives None). With
  ``{"key": True}`` it gives ``{"key": ..., "text": ...}`` (or ``{"key": ..., "frame": True}``):
  ``key`` names the focused element by its place, so the typer can tell a read
  of another element from one of the field it typed in.
- ``SETTLE_JS``: ``(el, {from, still, begin, timeout}) ->`` a promise of the
  element's box once it and its scroll stay the same over ``still`` animation
  frames in a row (see ``SETTLE_FRAMES`` in ``actions.py``).
- ``FRAMES_JS``: ``({frames, timeout}) ->`` a promise resolved once the page
  has drawn ``frames`` animation frames.
"""
from __future__ import annotations

import json
from importlib.resources import files

from .geometry import VIEWPORT_PADDING

_SOURCE = json.loads(files(__package__).joinpath("page_functions.json").read_text(encoding="utf-8"))

RESOLVE_SELECTOR_JS: str = _SOURCE["RESOLVE_SELECTOR_JS"]
HIT_TEST_JS: str = _SOURCE["HIT_TEST_JS"]
SCROLL_PLAN_JS: str = _SOURCE["SCROLL_PLAN_JS"]
BOX_JS: str = _SOURCE["BOX_JS"]
FRAME_VIEW_JS: str = _SOURCE["FRAME_VIEW_JS"]
FOCUSED_FIELD_JS: str = _SOURCE["FOCUSED_FIELD_JS"]
FIELD_TEXT_JS: str = _SOURCE["FIELD_TEXT_JS"]
SETTLE_JS: str = _SOURCE["SETTLE_JS"]
FRAMES_JS: str = _SOURCE["FRAMES_JS"]

SCROLL_PAD = max(20, VIEWPORT_PADDING + 5)
"""Top and bottom margin (px) of the band the target is scrolled into."""
SCROLL_EDGE = VIEWPORT_PADDING
"""Left and right margin (px) of the region the cursor may land in."""


def on_selector(fn: str) -> str:
    """A page function ``(el, arg) => ...`` run on the element a selector names,
    taking ``{"selector": ..., "arg": ...}``; None when nothing matches."""
    return (
        "(a) => { const el = (" + RESOLVE_SELECTOR_JS + ")(a.selector); "
        "return el ? (" + fn + ")(el, a.arg) : null }"
    )
