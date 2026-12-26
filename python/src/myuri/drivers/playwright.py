"""Default driver: wraps a Playwright (async) Page.

Typed against ``Any`` so myuri has no hard dependency on ``playwright`` — it is an
optional extra. Any object exposing the same ``mouse``/``keyboard``/``evaluate``/
``is_closed`` surface works (real Playwright pages, patchright, etc.).
"""
from __future__ import annotations

import asyncio
from typing import Any, Optional

from ..motion.click_model import default_click_hold_ms
from ..page_functions import FIELD_TEXT_JS
from ..typing_engine.typer import FieldReading
from .base import Driver, _keyed_field



# Whether an iframe element has the focus of its document, through open shadow roots.
_HOLDS_FOCUS_JS = """(frame) => {
  let el = frame.ownerDocument.activeElement
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement
  return el === frame
}"""


async def _field_in(frame: Any) -> Optional[FieldReading]:
    """The focused field in ``frame`` (its place and text), going into the frame of another origin that has the focus."""
    read = await frame.evaluate(FIELD_TEXT_JS, {"key": True})
    if not isinstance(read, dict):
        return None
    if "frame" not in read:
        return FieldReading(read["key"], read["text"])
    for child in frame.child_frames:
        try:
            element = await child.frame_element()
        except Exception:
            continue
        try:
            focused = await element.evaluate(_HOLDS_FOCUS_JS)
        finally:
            await element.dispose()
        if focused:
            inner = await _field_in(child)
            return inner and FieldReading(f"{read['key']}|{inner.key}", inner.text)
    return None


class PlaywrightDriver(Driver):
    def __init__(self, page: Any) -> None:
        self._page = page

    async def move(self, x: float, y: float) -> None:
        await self._page.mouse.move(x, y)

    async def click(self, button: str = "left", click_count: int = 1, hold_ms: Optional[float] = None) -> None:
        hold_s = (default_click_hold_ms(click_count) if hold_ms is None else hold_ms) / 1000.0
        await self._page.mouse.down(button=button, click_count=click_count)
        if hold_s > 0:
            await asyncio.sleep(hold_s)
        await self._page.mouse.up(button=button, click_count=click_count)

    async def mouse_down(self, button: str = "left") -> None:
        await self._page.mouse.down(button=button)

    async def mouse_up(self, button: str = "left") -> None:
        await self._page.mouse.up(button=button)

    async def field_text(self) -> Optional[str]:
        read = await self.field()
        return read.text if read is not None else None

    async def field(self) -> Optional[FieldReading]:
        main = getattr(self._page, "main_frame", None)
        if main is None:
            return await _keyed_field(self)
        return await _field_in(main)

    async def down(self, key: str) -> None:
        await self._page.keyboard.down(key)

    async def up(self, key: str) -> None:
        await self._page.keyboard.up(key)

    async def wheel(self, delta_x: float, delta_y: float) -> None:
        await self._page.mouse.wheel(delta_x, delta_y)

    async def press(self, key: str, delay: Optional[float] = None) -> None:
        if delay is not None:
            await self._page.keyboard.press(key, delay=delay)
        else:
            await self._page.keyboard.press(key)

    async def insert_text(self, text: str) -> None:
        await self._page.keyboard.insert_text(text)

    async def evaluate(self, js: str, arg: Any = None) -> Any:
        return await self._page.evaluate(js, arg)

    def is_closed(self) -> bool:
        return bool(self._page.is_closed())


def from_playwright(page: Any) -> Driver:
    """Convenience constructor: ``create_cursor(from_playwright(page))``."""
    return PlaywrightDriver(page)


def driver_from_page(page: Any) -> Driver:
    """Infer a driver from a page object. Currently returns a
    :class:`PlaywrightDriver` (also covers patchright). Pass an explicit driver
    for other backends."""
    return PlaywrightDriver(page)
