"""The Cursor's reads of the page, each one ``driver.evaluate``, so a driver
needs no selector engine. Mirrors the JS ``page.ts``: selectors are resolved in
the page (``RESOLVE_SELECTOR_JS``) and geometry is in the top page's viewport,
where mouse input is dispatched.
"""
from __future__ import annotations

import time
from typing import Any, Awaitable, Callable, Optional

from .actions import SETTLE_FRAMES
from .drivers.base import Driver
from .page_functions import BOX_JS, FRAMES_JS, on_selector
from .types import BoundingBox, ViewportSize

_VIEWPORT_JS = (
    "() => ({width: window.innerWidth || document.documentElement.clientWidth,"
    " height: window.innerHeight || document.documentElement.clientHeight})"
)
_BOX_ON_SELECTOR = on_selector(BOX_JS)


async def viewport_of(driver: Driver) -> ViewportSize:
    """Viewport dimensions, robust to quirks mode and null-viewport fingerprints."""
    vp = await driver.evaluate(_VIEWPORT_JS, None)
    if not vp or not vp.get("width") or not vp.get("height"):
        raise RuntimeError("myuri: could not read viewport size")
    return ViewportSize(width=vp["width"], height=vp["height"])


async def bounding_box_of(driver: Driver, selector: str) -> Optional[BoundingBox]:
    """Bounding box of a selector in the top page's viewport, or None if it is not found or has no size."""
    box = await driver.evaluate(_BOX_ON_SELECTOR, {"selector": selector, "arg": None})
    return None if box is None else BoundingBox(x=box["x"], y=box["y"], width=box["width"], height=box["height"])


async def scroll_offset_of(driver: Driver) -> float:
    """The page's vertical scroll offset."""
    return await driver.evaluate("() => window.scrollY", None)


async def next_frames(driver: Driver, frames: int, timeout: Optional[float] = None) -> None:
    """Wait for the page to draw ``frames`` animation frames (``FRAMES_JS``),
    at most ``timeout`` ms (``SETTLE_FRAMES["timeout"]`` at most)."""
    cap = SETTLE_FRAMES["timeout"] if timeout is None else max(0.0, min(timeout, SETTLE_FRAMES["timeout"]))
    await driver.evaluate(FRAMES_JS, {"frames": frames, "timeout": cap})


async def until_still(driver: Driver, read: Callable[[], Awaitable[Any]]) -> Any:
    """Read ``read`` once a frame until it gives the same value
    ``SETTLE_FRAMES["still"]`` frames in a row, or ``SETTLE_FRAMES["timeout"]``
    ms pass. Returns the last value."""
    deadline = time.monotonic() + SETTLE_FRAMES["timeout"] / 1000.0
    last = await read()
    same = 0
    while same < SETTLE_FRAMES["still"] and time.monotonic() < deadline:
        await next_frames(driver, 1)
        now = await read()
        if now == last:
            same += 1
        else:
            same, last = 0, now
    return last


async def wait_for_element(driver: Driver, selector: str, timeout: float) -> bool:
    """Look once a frame until the selector names an element with a size, or ``timeout`` ms pass. Returns whether it did."""
    deadline = time.monotonic() + timeout / 1000.0
    while True:
        if driver.is_closed():
            return False
        if await bounding_box_of(driver, selector):
            return True
        if time.monotonic() >= deadline:
            return False
        await next_frames(driver, 1, (deadline - time.monotonic()) * 1000.0)
