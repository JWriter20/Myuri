"""Buttons in frames that show whole, and in frames that do not (mirrors the pages of js/test/framehost.spec.ts).

Skipped without Playwright or a browser it can launch (``CHROMIUM_PATH`` names one).
"""
import html
import os
import time

import pytest

playwright = pytest.importorskip("playwright.async_api")

from myuri.actions import CUT_OFF, Actions, Missed  # noqa: E402
from myuri.drivers import from_playwright  # noqa: E402
from myuri.rng import make_rng  # noqa: E402

RECORD = (
    "<script>window.presses = []; "
    "addEventListener('mousedown', (e) => presses.push(e.target.id || e.target.tagName), true)</script>"
)
BUTTON = (
    f'<!doctype html><html><body style="margin:0">{RECORD}'
    '<button id="target" style="position:absolute;left:200px;top:150px;width:80px;height:40px"></button></body></html>'
)


def frame(style: str = "") -> str:
    """A frame of 300x200 with the button at (200, 150) of it; ``SANDBOX`` is replaced to give it another origin."""
    return f'<iframe SANDBOX style="width:300px;height:200px;border:0;{style}" srcdoc="{html.escape(BUTTON)}"></iframe>'


def root(mode: str, content: str) -> str:
    return f'<div><template shadowrootmode="{mode}">{content}</template></div>'


F = frame()
HELD = frame("position:absolute")
SCALED = "transform:scale(1.5);transform-origin:0 0"
SMALL = "width:100px;height:60px;overflow:hidden"
COVER = '<div style="position:absolute;left:0;top:0;width:500px;height:400px"></div>'

WHOLE = {
    "in a closed root": root("closed", F),
    "in an open root in a closed one": root("closed", root("open", F)),
    "in a closed root in a closed one": root("closed", root("closed", F)),
    "scaled": frame(f"border:10px solid;padding:10px;{SCALED}"),
    "in a scaled box": f'<div style="width:300px;height:200px;overflow:hidden;{SCALED}">{F}</div>',
    "in an inline box": f'<span style="overflow:hidden">{F}</span>',
    "in no box": f'<div style="display:contents;overflow:hidden">{F}</div>',
    "in a foreignObject": f'<svg width="400" height="300"><foreignObject width="400" height="300">{F}</foreignObject></svg>',
    "within a clip margin": f'<div style="width:300px;height:60px;overflow:clip;overflow-clip-margin:300px">{F}</div>',
    "in a popover": f'<div style="{SMALL};transform:translate(0)"><div id="pop" popover="manual">{F}</div></div>'
    "<script>pop.showPopover()</script>",
    "in a modal dialog": f'<div style="{SMALL};transform:translate(0)"><dialog id="modal">{F}</dialog></div>'
    "<script>modal.showModal()</script>",
    "out of an inline transform": f'<div style="{SMALL}"><span style="transform:translate(0)">{HELD}</span></div>',
    "out of a size container": f'<div style="{SMALL}"><div style="container-type:inline-size">{HELD}</div></div>',
    "out of a contained table row": f'<div style="{SMALL}"><table><tr style="contain:paint"><td>{HELD}</td></tr></table></div>',
    "within a clip margin from the border": '<div style="width:300px;height:60px;border:60px solid;overflow:clip;'
    f'overflow-clip-margin:border-box 80px">{F}</div>',
}
COVERED = "<div> intercepts pointer events"
NOT_WHOLE = {
    "covered over its closed root": (root("closed", F) + COVER, COVERED),
    "covered in its closed root": (root("closed", F + COVER), COVERED),
    "covered in the closed root around its own": (root("closed", root("closed", F) + COVER), COVERED),
    "cut by a scaled box": (f'<div style="width:300px;height:120px;overflow:clip;{SCALED}">{F}</div>', CUT_OFF),
    "scaled past a box": (f'<div style="width:290px;height:300px;overflow:clip">{frame(SCALED)}</div>', CUT_OFF),
    "past a clip margin": (
        f'<div style="width:300px;height:60px;overflow:clip;overflow-clip-margin:20px">{F}</div>', CUT_OFF),
    "past a clip margin from the content": (
        '<div style="width:300px;height:60px;padding:90px 0;overflow:clip;'
        f'overflow-clip-margin:content-box 80px">{F}</div>', CUT_OFF),
    "cut in a popover": (
        f'<div id="pop" popover="manual"><div style="width:300px;height:120px;overflow:clip">{F}</div></div>'
        "<script>pop.showPopover()</script>", CUT_OFF),
}


class HandleHost:
    """A host whose targets are Playwright element handles, which says what frames are around them."""

    def __init__(self, page):
        self.page = page
        self.driver = from_playwright(page)
        self.move = self.driver.move
        self.wheel = self.driver.wheel
        self.click = self.driver.click

    def evaluate(self, target, fn, arg):
        return target.evaluate(fn, arg)

    async def frames(self, target):
        around = []
        within = await target.owner_frame()
        while within.parent_frame:
            around.append(await within.frame_element())
            within = within.parent_frame
        return around

    async def offset(self, target):
        box = await target.bounding_box()
        x, y = await target.evaluate("(el) => { const r = el.getBoundingClientRect(); return [r.x, r.y] }")
        return box["x"] - x, box["y"] - y

    async def viewport(self):
        return 900, 600

    def now(self):
        return time.monotonic() * 1000

    async def sleep(self, ms):
        await self.page.wait_for_timeout(ms)


@pytest.fixture
async def browser():
    async with playwright.async_playwright() as p:
        try:
            browser = await p.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH"))
        except Exception as e:  # no browser installed for this Playwright
            pytest.skip(f"no browser: {str(e).splitlines()[0]}")
        yield browser
        await browser.close()


async def click_in(browser, body, sandbox):
    """Click the frame's button: why it missed, or None, and what was pressed in the page and the frame."""
    page = await browser.new_page(viewport={"width": 900, "height": 600})
    await page.set_content(f'<!doctype html><html><body style="margin:0">{RECORD}{body.replace("SANDBOX", sandbox)}</body></html>')
    top, inner = page.frames
    target = await inner.wait_for_selector("#target", state="attached")
    actions = Actions(HandleHost(page), make_rng(7), os="windows", asynchronous=True)
    missed = None
    try:
        await actions.run(actions.click(target, attempts=1))
    except Missed as e:
        missed = str(e)
    return missed, await top.evaluate("() => presses") + await inner.evaluate("() => presses")


ORIGINS = pytest.mark.parametrize("sandbox", ["", 'sandbox="allow-scripts"'], ids=["same-origin", "cross-origin"])


@pytest.mark.asyncio
@ORIGINS
@pytest.mark.parametrize("where", WHOLE)
async def test_presses_a_button_in_a_frame_that_shows_whole(browser, where, sandbox):
    assert await click_in(browser, WHOLE[where], sandbox) == (None, ["target"])


@pytest.mark.asyncio
@ORIGINS
@pytest.mark.parametrize("where", NOT_WHOLE)
async def test_misses_a_button_in_a_frame_that_is_covered_or_cut_off(browser, where, sandbox):
    body, why = NOT_WHOLE[where]
    assert await click_in(browser, body, sandbox) == (why, [])
