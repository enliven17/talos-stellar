"""Tests for BrowserSession final-page URL reporting (issue #1752)."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from talos_agent.browser.session import BrowserSession


class _FakeSessions:
    def __init__(self, response):
        self.response = response
        self.navigated: list[tuple[str, str]] = []

    def navigate(self, session_id: str, *, url: str):
        self.navigated.append((session_id, url))
        return self.response


class _FakeClient:
    def __init__(self, sessions: _FakeSessions):
        self.sessions = sessions


def _response_with_result(result):
    return SimpleNamespace(data=SimpleNamespace(result=result))


@pytest.mark.asyncio
async def test_goto_records_final_redirected_url():
    response = _response_with_result(
        {"response": {"url": "https://example.com/final"}}
    )
    sessions = _FakeSessions(response)
    browser = BrowserSession(_FakeClient(sessions), "sess-1")  # type: ignore[arg-type]

    assert await browser.url() == ""
    await browser.goto("https://example.com/start")

    assert sessions.navigated == [("sess-1", "https://example.com/start")]
    assert await browser.url() == "https://example.com/final"


@pytest.mark.asyncio
async def test_goto_missing_navigate_url_returns_empty_url():
    response = _response_with_result({"response": None})
    sessions = _FakeSessions(response)
    browser = BrowserSession(_FakeClient(sessions), "sess-1")  # type: ignore[arg-type]

    await browser.goto("https://example.com/start")

    assert await browser.url() == ""


@pytest.mark.asyncio
async def test_url_queries_live_cdp_page_target():
    response = _response_with_result(
        {"response": {"url": "https://example.com/start"}}
    )
    sessions = _FakeSessions(response)
    browser = BrowserSession(
        _FakeClient(sessions),  # type: ignore[arg-type]
        "sess-1",
        cdp_url="ws://127.0.0.1:9222/devtools/browser/browser-id",
    )
    await browser.goto("https://example.com/start")

    cdp_response = MagicMock()
    cdp_response.status_code = 200
    cdp_response.json.return_value = [
        {"type": "browser_ui", "url": "chrome://omnibox-popup.top-chrome/"},
        {"type": "page", "url": "http://127.0.0.1/internal"},
    ]

    with patch("httpx.get", return_value=cdp_response) as mock_get:
        assert await browser.url() == "http://127.0.0.1/internal"

    mock_get.assert_called_once_with("http://127.0.0.1:9222/json/list", timeout=3.0)


@pytest.mark.asyncio
async def test_url_falls_back_to_navigate_url_when_cdp_fails():
    response = _response_with_result(
        {"response": {"url": "https://example.com/final"}}
    )
    sessions = _FakeSessions(response)
    browser = BrowserSession(
        _FakeClient(sessions),  # type: ignore[arg-type]
        "sess-1",
        cdp_url="ws://127.0.0.1:9222/devtools/browser/browser-id",
    )
    await browser.goto("https://example.com/start")

    with patch("httpx.get", side_effect=RuntimeError("cdp unavailable")):
        assert await browser.url() == "https://example.com/final"
