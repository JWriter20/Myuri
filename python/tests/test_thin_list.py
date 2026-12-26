"""A row of a list showing a thin strip above the viewport edge (mirrors js/test/thinlist.spec.ts).

Skipped without Playwright or a browser it can launch (``CHROMIUM_PATH`` names one).
"""
import math
import os

import pytest

playwright = pytest.importorskip("playwright.async_api")

from myuri import ClickOptions, Vector, create_cursor  # noqa: E402
from myuri.drivers import from_playwright  # noqa: E402
from myuri.page_functions import SCROLL_EDGE, SCROLL_PAD, SCROLL_PLAN_JS  # noqa: E402

# Camoucat turns each wheel event into whole notches, 132 px each: a scroll is placed only to within a notch.
NOTCH = 132
LIST_STATE_JS = """() => {
  const r = document.getElementById('menu').getBoundingClientRect()
  return { overList: document.getElementById('menu').matches(':hover'), listShows: Math.min(r.bottom, innerHeight) - Math.max(r.top, 0) }
}"""


def page_html(top: int) -> str:
    """A 300px list of 50 rows of 37px whose top is at ``top`` (applicantpro's State / Province menu)."""
    rows = "".join(
        f'<div id="r{i}" style="height:37px;line-height:37px" onclick="document.title=\'clicked {i}\'">Row {i}</div>'
        for i in range(1, 51)
    )
    return (
        '<!doctype html><html><body style="margin:0;height:3000px">'
        f'<div id="menu" style="position:absolute;left:400px;top:{top}px;width:200px;height:300px;'
        f'overflow-y:auto;background:#eee">{rows}</div></body></html>'
    )


def notched(page, wheels):
    driver = from_playwright(page)
    wheel = driver.wheel

    async def notched_wheel(dx, dy):
        wheels.append(await page.evaluate(LIST_STATE_JS))
        await wheel(dx, dy and math.copysign(max(1, round(abs(dy) / 100)) * NOTCH, dy))

    driver.wheel = notched_wheel
    return driver


@pytest.fixture
async def page():
    async with playwright.async_playwright() as p:
        try:
            browser = await p.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH"))
        except Exception as e:  # no browser installed for this Playwright
            pytest.skip(f"no browser: {str(e).splitlines()[0]}")
        yield await browser.new_page(viewport={"width": 1280, "height": 800})
        await browser.close()


def cursor_for(page, wheels):
    return create_cursor(notched(page, wheels), seed=1, os="linux", settings={"scroll": {"device": "mouse"}}, start=Vector(640, 400))


@pytest.mark.asyncio
@pytest.mark.parametrize("shown", [20, 40, 60, 80, 300])
async def test_scrolls_the_list_into_view_then_wheels_it_to_the_row(page, shown):
    await page.set_content(page_html(800 - shown))
    wheels = []
    await cursor_for(page, wheels).click("#r23", ClickOptions(max_tries=1))
    assert await page.title() == "clicked 23"
    # The list is wheeled only where it shows a row and a notch of itself, or all of itself.
    list_wheels = [w for w in wheels if w["overList"]]
    assert list_wheels
    for w in list_wheels:
        assert w["listShows"] >= min(37 + 100, 300) - 20


@pytest.mark.asyncio
async def test_a_row_already_in_view_is_clicked_without_a_wheel(page):
    await page.set_content(page_html(100))
    wheels = []
    await cursor_for(page, wheels).click("#r5", ClickOptions(max_tries=1))
    assert await page.title() == "clicked 5"
    assert wheels == []
    assert await page.evaluate("() => [scrollY, document.getElementById('menu').scrollTop]") == [0, 0]


async def plan(page, selector, **extra):
    handle = await page.query_selector(selector)
    args = {"finishPosition": 0.5, "pad": SCROLL_PAD, "edge": SCROLL_EDGE, "fromX": 640, "fromY": 400, **extra}
    return await handle.evaluate(SCROLL_PLAN_JS, args)


@pytest.mark.asyncio
async def test_without_a_wheel_step_wheels_the_list_where_it_shows_as_before(page):
    # 50px of the list shows; its 200px row is below that.
    await page.set_content(
        '<!doctype html><body style="margin:0;height:3000px">'
        '<div id="list" style="position:absolute;top:730px;left:400px;width:200px;height:300px;overflow-y:auto">'
        '<div style="height:100px"></div><div id="tall" style="height:200px">tall</div><div style="height:400px"></div>'
        "</div></body>"
    )
    p = await plan(page, "#tall")
    assert p["isPage"] is False
    assert p["deltaY"] > 0
    # With the step, the page shows more of the list first.
    assert (await plan(page, "#tall", step=100))["isPage"] is True


@pytest.mark.asyncio
async def test_tells_the_page_from_a_list_that_hides_its_overflow_once_the_list_no_longer_cuts_the_target_off(page):
    await page.set_content(
        '<!doctype html><body style="margin:0;height:3000px">'
        '<div id="list" style="position:absolute;top:650px;left:400px;width:200px;height:200px;overflow:hidden">'
        '<div style="height:500px"></div><div id="row" style="height:37px">row</div><div style="height:500px"></div>'
        "</div></body>"
    )
    # The list cuts the row off: the list is the scroller.
    in_list = await plan(page, "#row")
    assert in_list["isPage"] is False
    assert in_list["wheelOnly"] is True
    # Its handler scrolled the row inside it, below the viewport's clear band: now only the page can move it.
    await page.evaluate("() => { document.getElementById('list').scrollTop = 360 }")
    page_step = await plan(page, "#row")
    assert page_step["isPage"] is True
    assert page_step["scroller"] == "page"
    assert in_list["scroller"] != page_step["scroller"]
