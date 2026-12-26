"""A target and the pinned bars at the top of the page (mirrors js/test/pinnedbars.spec.ts).

Skipped without Playwright or a browser it can launch (``CHROMIUM_PATH`` names one).
"""
import os

import pytest

playwright = pytest.importorskip("playwright.async_api")

from myuri import ClickOptions, Vector, create_cursor  # noqa: E402
from myuri.drivers import from_playwright  # noqa: E402


def popup_html(top: int) -> str:
    """Two pinned bars at the top (0..87 and 87..148) and a position:fixed popup host drawn above them, whose shadow
    root holds a header at ``top`` px: Darwinbox's calendar, opened upward."""
    return (
        '<!doctype html><html><body style="margin:0;height:3000px">'
        '<div style="position:fixed;top:0;left:0;right:0;height:87px;background:#ccd;z-index:10">app bar</div>'
        '<div style="position:sticky;top:87px;height:61px;background:#dde;z-index:10;margin-top:87px">tabs</div>'
        f'<div id="host" style="position:fixed;left:36px;top:{top - 8}px;width:284px;height:354px;background:#fff;'
        'border:1px solid #888;z-index:1000"></div>'
        "<script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = "
        "'<header style=\"margin:8px 46px;height:40px;line-height:40px\"><div id=\"switch\" style=\"width:192px\" "
        "onclick=\"document.title=\\'clicked\\'\">December 2008</div></header>'; scrollTo(0, 424);</script>"
        "</body></html>"
    )


@pytest.fixture
async def page():
    async with playwright.async_playwright() as p:
        try:
            browser = await p.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH"))
        except Exception as e:  # no browser installed for this Playwright
            pytest.skip(f"no browser: {str(e).splitlines()[0]}")
        yield await browser.new_page(viewport={"width": 1280, "height": 800})
        await browser.close()


def cursor_for(page):
    return create_cursor(from_playwright(page), seed=1, start=Vector(640, 400))


@pytest.mark.asyncio
@pytest.mark.parametrize("top", [114, 140, 160, 274])
async def test_clicks_the_header_of_a_fixed_popup_drawn_over_the_bars(page, top):
    await page.set_content(popup_html(top))
    await cursor_for(page).click("#host >> #switch", ClickOptions(max_tries=1))
    assert await page.title() == "clicked"
    # Nothing can scroll a fixed popup: the page stays where it was.
    assert await page.evaluate("() => scrollY") == 424


@pytest.mark.asyncio
async def test_clicks_a_label_inside_a_button_of_a_fixed_popup_drawn_over_the_bars(page):
    # The label takes no pointer events, so a press on it lands on its button, which the hit test takes as the label.
    html = popup_html(114).replace(
        "<div id=\"switch\" style=\"width:192px\" onclick=\"document.title=\\'clicked\\'\">December 2008</div>",
        "<button style=\"width:192px;height:40px;padding:0;border:0\" onclick=\"document.title=\\'clicked\\'\">"
        "<span id=\"switch\" style=\"pointer-events:none\">December 2008</span></button>",
    )
    await page.set_content(html)
    assert await page.evaluate("() => document.getElementById('host').shadowRoot.querySelector('button') != null")
    await cursor_for(page).click("#host >> #switch", ClickOptions(max_tries=1))
    assert await page.title() == "clicked"


@pytest.mark.asyncio
async def test_scrolls_a_target_in_the_page_out_from_under_a_sticky_bar_before_clicking_it(page):
    await page.set_content(
        '<!doctype html><html><body style="margin:0;height:3000px">'
        '<div style="position:sticky;top:0;height:148px;background:#dde;z-index:10">tabs</div>'
        '<button id="b" style="position:absolute;top:1000px;left:100px;width:200px;height:40px" '
        "onclick=\"document.title='clicked'\">b</button>"
        "<script>scrollTo(0, 1000 - 60)</script></body></html>"
    )
    await cursor_for(page).click("#b", ClickOptions(max_tries=1))
    assert await page.title() == "clicked"
    assert await page.evaluate("() => document.getElementById('b').getBoundingClientRect().top") >= 148
