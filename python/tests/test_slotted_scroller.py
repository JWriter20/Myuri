"""A field below the fold of a scroller (mirrors js/test/slottedscroller.spec.ts).

Skipped without Playwright or a browser it can launch (``CHROMIUM_PATH`` names one).
"""
import os

import pytest

playwright = pytest.importorskip("playwright.async_api")

from myuri import ClickOptions, Vector, create_cursor  # noqa: E402
from myuri.drivers import from_playwright  # noqa: E402

SCROLLER_TOP_JS = "() => (document.getElementById('shell').shadowRoot ?? document).getElementById('scroller').scrollTop"


def page_html(slotted: bool) -> str:
    """The page scrolls in a box the viewport's height, with a select 1000px down and the body hiding its overflow.
    With ``slotted`` the box is in a shadow root and the form is slotted into it (UKG's ukg-layout-container): the
    scroller is on the select's way up as drawn (its slot), not on its way up by parents. Without, the box is the
    form's parent."""
    return (
        '<!doctype html><html><body style="margin:0;height:100vh;overflow:hidden">'
        '<div id="shell" style="display:block;height:100vh"></div>'
        "<script>"
        "const shell = document.getElementById('shell');"
        "const form = '<div style=\"height:1000px\">top</div><select id=\"far\" "
        "onmousedown=\"document.title=\\'pressed\\'\"><option>a</option><option>b</option></select>"
        "<div style=\"height:1500px\"></div>';"
        f"if ({'true' if slotted else 'false'}) {{"
        "  shell.attachShadow({ mode: 'open' }).innerHTML = "
        "'<div id=\"scroller\" style=\"height:100vh;overflow-y:auto\"><slot></slot></div>';"
        "  shell.innerHTML = form;"
        "} else {"
        "  shell.innerHTML = '<div id=\"scroller\" style=\"height:100vh;overflow-y:auto\">' + form + '</div>';"
        "}"
        "</script></body></html>"
    )


@pytest.fixture
async def browser():
    async with playwright.async_playwright() as p:
        try:
            browser = await p.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH"))
        except Exception as e:  # no browser installed for this Playwright
            pytest.skip(f"no browser: {str(e).splitlines()[0]}")
        yield browser
        await browser.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("height", [600, 800, 1000])
@pytest.mark.parametrize("slotted", [False, True], ids=["around-it", "slotted-into"])
async def test_presses_a_field_below_the_fold_of_a_scroller(browser, slotted, height):
    page = await browser.new_page(viewport={"width": 1280, "height": height})
    await page.set_content(page_html(slotted))
    cursor = create_cursor(from_playwright(page), seed=1, start=Vector(640, height / 2))
    await cursor.click("#far", ClickOptions(max_tries=1))
    assert await page.title() == "pressed"
    # The scroller moved the field into view; the page, which hides its overflow, did not move.
    assert await page.evaluate(SCROLLER_TOP_JS) > 0
    assert await page.evaluate("() => scrollY") == 0
    await page.close()
