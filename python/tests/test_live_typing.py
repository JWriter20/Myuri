"""Typing into fields in a real browser: the field holds exactly the text (mirrors js/test/humanclick.spec.ts).

Skipped without Playwright or a browser it can launch (``CHROMIUM_PATH`` names one).
"""
import os

import pytest

playwright = pytest.importorskip("playwright.async_api")

from myuri import create_cursor  # noqa: E402
from myuri.drivers import from_playwright  # noqa: E402

# The page loses the 3rd character key, as a page busy with another key can.
LOSE_THIRD = (
    "<script>let n = 0; document.addEventListener('keydown', (e) => "
    "{ if (e.key.length === 1 && ++n === 3) e.preventDefault() }, true)</script>"
)
TEXT = "Synthetic answer 7.6"


@pytest.fixture
async def page():
    async with playwright.async_playwright() as p:
        try:
            browser = await p.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH"))
        except Exception as e:  # no browser installed for this Playwright
            pytest.skip(f"no browser: {str(e).splitlines()[0]}")
        yield await browser.new_page()
        await browser.close()


async def type_into(page):
    cursor = create_cursor(from_playwright(page), seed=3, settings={"typing": {"mistake_multiplier": 0}})
    return await cursor.type(TEXT)


@pytest.mark.asyncio
async def test_a_lost_key_is_retyped_in_an_editor(page):
    await page.set_content(f'<div id="ed" contenteditable style="width:300px;min-height:30px"></div>{LOSE_THIRD}')
    await page.focus("#ed")
    assert (await type_into(page)).verified
    assert await page.inner_text("#ed") == TEXT


@pytest.mark.asyncio
async def test_a_lost_key_is_retyped_in_a_field_inside_a_shadow_root(page):
    await page.set_content(
        "<x-field></x-field><script>customElements.define('x-field', class extends HTMLElement "
        "{ constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<input>' } })</script>" + LOSE_THIRD
    )
    await page.locator("x-field input").focus()
    assert (await type_into(page)).verified
    assert await page.locator("x-field input").input_value() == TEXT


@pytest.mark.asyncio
async def test_a_lost_key_is_retyped_in_a_field_in_a_frame_of_another_origin(page):
    inner = f'<!doctype html><input id="f">{LOSE_THIRD}'.replace('"', "&quot;")
    await page.set_content(f'<iframe sandbox="allow-scripts" srcdoc="{inner}" style="width:400px;height:100px"></iframe>')
    field = page.frame_locator("iframe").locator("#f")
    await field.focus()
    assert (await type_into(page)).verified
    assert await field.input_value() == TEXT


@pytest.mark.asyncio
async def test_a_field_in_a_closed_shadow_root_is_reported_unread(page):
    await page.set_content(
        "<x-closed></x-closed><script>customElements.define('x-closed', class extends HTMLElement "
        "{ constructor() { super(); const r = this.attachShadow({ mode: 'closed' }); r.innerHTML = '<input>'; "
        "this.focusInner = () => r.querySelector('input').focus() } })</script>"
    )
    await page.evaluate("document.querySelector('x-closed').focusInner()")
    result = await type_into(page)
    assert not result.verified
    assert "no text field has the focus" in result.reason
