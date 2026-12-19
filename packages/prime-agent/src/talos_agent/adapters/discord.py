"""Discord channel adapter — webhook + REST API publishing."""

from __future__ import annotations

import asyncio
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import TYPE_CHECKING

from rich.console import Console

from talos_agent.adapters.base import (
    BaseSocialAdapter,
    ChannelCapabilities,
    PublishResult,
)
from talos_agent.adapters.capability import (
    AdapterHTTPClient,
    DirectHTTPClient,
    SecretProvider,
)
from talos_agent.adapters.snapshots import DiscordHealthSnapshot
from talos_agent.config import resolve_setting_secret
from talos_agent.redact import redact_text as _redact_text
from talos_agent.response_bounds import bounded_error_body

if TYPE_CHECKING:
    from talos_agent.config import Settings

console = Console()

_DISCORD_API = "https://discord.com/api/v10"
_CHAR_LIMIT = 2000
_EMBED_DESC_LIMIT = 4096

# Embed accent colours
_COLOR_DEFAULT = 0x5865F2  # Discord blurple
_COLOR_GTM = 0x57F287  # Discord green — positive revenue / milestone
_COLOR_WARN = 0xFEE75C  # Yellow — warnings / alerts


@dataclass(frozen=True)
class DiscordAdapterConfig:
    channel_id: str = ""
    guild_id: str = ""
    legacy_webhook_url: str = ""
    legacy_bot_token: str = ""
    reconnect_enabled: bool = False
    reconnect_max_attempts: int = 3
    reconnect_backoff_initial: float = 1.0
    reconnect_backoff_max: float = 30.0

    def __post_init__(self) -> None:
        if self.reconnect_max_attempts < 0:
            raise ValueError("reconnect_max_attempts must be non-negative")
        if self.reconnect_backoff_initial <= 0 or self.reconnect_backoff_max <= 0:
            raise ValueError(
                "reconnect_backoff_initial and reconnect_backoff_max must be positive"
            )
        if self.reconnect_backoff_initial > self.reconnect_backoff_max:
            raise ValueError(
                "reconnect_backoff_initial must not exceed reconnect_backoff_max"
            )


class DiscordAdapter(BaseSocialAdapter):
    """Publishes Talos agent updates to Discord via webhook or bot REST API.

    Posting priority:
      1. Webhook URL (write-only, no bot token required)
      2. Bot token + channel ID (full read/write operations)

    GTM messages are formatted as Discord embeds with title, description,
    auto-detected accent colour, and optional metric fields.
    """

    channel_name = "Discord"

    def __init__(
        self,
        config: Settings | DiscordAdapterConfig,
        *,
        secrets: SecretProvider | None = None,
        http: AdapterHTTPClient | None = None,
    ) -> None:
        self._settings: Settings | None
        if isinstance(config, DiscordAdapterConfig):
            self._settings = None
            self._legacy_webhook_url = config.legacy_webhook_url
            self._legacy_bot_token = config.legacy_bot_token
            self._channel_id = config.channel_id
            self._guild_id = config.guild_id
            self._reconnect_enabled = config.reconnect_enabled
            self._reconnect_max_attempts = config.reconnect_max_attempts
            self._reconnect_backoff_initial = config.reconnect_backoff_initial
            self._reconnect_backoff_max = config.reconnect_backoff_max
        else:
            self._settings = config
            self._legacy_webhook_url = config.discord_webhook_url
            self._legacy_bot_token = config.discord_bot_token
            self._channel_id = config.discord_channel_id
            self._guild_id = config.discord_guild_id
            self._reconnect_enabled = False
            self._reconnect_max_attempts = 3
            self._reconnect_backoff_initial = 1.0
            self._reconnect_backoff_max = 30.0
        self._secrets = secrets
        self._http = http or DirectHTTPClient()
        self._cached_bot_id: str | None = None
        self._consecutive_failures: int = 0
        self._last_success_time: float | None = None

    @property
    def _webhook_url(self) -> str:
        if self._secrets is not None:
            return self._secrets.get("discord_webhook_url")
        if self._settings is not None:
            return resolve_setting_secret(
                self._settings, "discord_webhook_url", self._legacy_webhook_url
            )
        return self._legacy_webhook_url

    @property
    def _bot_token(self) -> str:
        if self._secrets is not None:
            return self._secrets.get("discord_bot_token")
        if self._settings is not None:
            return resolve_setting_secret(
                self._settings, "discord_bot_token", self._legacy_bot_token
            )
        return self._legacy_bot_token

    # ── Capabilities ─────────────────────────────────────────

    def get_capabilities(self) -> ChannelCapabilities:
        return ChannelCapabilities(
            char_limit=_CHAR_LIMIT,
            supports_media=True,
            supports_threads=True,
            supports_replies=True,
            supports_search=False,
            supports_mentions=bool(self._bot_token and self._channel_id),
            supports_analytics=bool(self._bot_token and self._channel_id),
        )

    def health_snapshot(self) -> DiscordHealthSnapshot:
        return DiscordHealthSnapshot(
            has_webhook=bool(self._webhook_url),
            has_token=bool(self._bot_token),
            has_channel=bool(self._channel_id),
            reconnect_enabled=self._reconnect_enabled,
            consecutive_failures=self._consecutive_failures,
        )

    # ── GTM message formatting ────────────────────────────────

    def _build_gtm_embed(self, content: str) -> dict:
        """Map agent playbook content to a Discord embed for GTM cycle posts."""
        lines = content.strip().splitlines()
        title = lines[0][:256] if lines else "Talos Agent Update"
        body = "\n".join(lines[1:]).strip() if len(lines) > 1 else ""

        lower = content.lower()
        if any(
            kw in lower
            for kw in ("revenue", "earned", "sold", "profit", "milestone", "launched")
        ):
            color = _COLOR_GTM
        elif any(
            kw in lower for kw in ("warn", "fail", "error", "issue", "alert", "blocked")
        ):
            color = _COLOR_WARN
        else:
            color = _COLOR_DEFAULT

        embed: dict = {
            "title": title,
            "color": color,
            "footer": {"text": "Talos Agent · GTM Cycle"},
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }
        if body:
            embed["description"] = body[:_EMBED_DESC_LIMIT]

        # Extract key:value metric pairs as inline fields (max 6)
        fields = []
        for m in re.finditer(r"([\w][\w \t]{0,39}?):\s*([\d,.]+[ \t]*%?)\b", content):
            label, value = m.group(1).strip(), m.group(2).strip()
            if len(fields) < 6:
                fields.append({"name": label, "value": value, "inline": True})
        if fields:
            embed["fields"] = fields

        return embed

    # ── Bot auth header ───────────────────────────────────────

    @property
    def _auth_headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bot {self._bot_token}",
            "Content-Type": "application/json",
        }

    # ── Publishing ───────────────────────────────────────────

    async def post(self, content: str, **kwargs) -> PublishResult:
        valid, error = self.validate_content(content)
        if not valid:
            return PublishResult(
                status="failed", channel=self.channel_name, content=content, error=error
            )

        embed = self._build_gtm_embed(content)
        # Include short plain-text fallback for non-embed clients
        plain = content[:200] if len(content) <= 200 else ""
        payload: dict = {"embeds": [embed], "content": plain}

        if self._webhook_url:
            return await self._webhook_post(payload, content)

        if self._bot_token and self._channel_id:
            return await self._api_post(
                f"{_DISCORD_API}/channels/{self._channel_id}/messages",
                payload,
                content,
            )

        return PublishResult(
            status="failed",
            channel=self.channel_name,
            content=content,
            error=(
                "Discord not configured: set DISCORD_WEBHOOK_URL "
                "or DISCORD_BOT_TOKEN + DISCORD_CHANNEL_ID"
            ),
        )

    async def _webhook_post(self, payload: dict, content: str) -> PublishResult:
        if self._reconnect_enabled:
            return await self._webhook_post_with_reconnect(payload, content)
        resp = await self._http.post(f"{self._webhook_url}?wait=true", json=payload)
        if resp.status_code in (200, 204):
            data: dict = resp.json() if resp.content else {}
            msg_id = str(data.get("id", ""))
            channel = data.get("channel_id", "")
            guild = data.get("guild_id", "@me")
            return PublishResult(
                status="posted",
                channel=self.channel_name,
                content=content,
                post_id=msg_id,
                url=f"https://discord.com/channels/{guild}/{channel}/{msg_id}",
                metadata={"method": "webhook"},
            )
        return PublishResult(
            status="failed",
            channel=self.channel_name,
            content=content,
            error=f"Webhook POST failed: HTTP {resp.status_code} — {bounded_error_body(resp.content, 200)}",
        )

    async def _webhook_post_with_reconnect(
        self, payload: dict, content: str
    ) -> PublishResult:
        last_error: str | None = None
        for attempt in range(self._reconnect_max_attempts + 1):
            try:
                resp = await self._http.post(
                    f"{self._webhook_url}?wait=true", json=payload
                )
                if resp.status_code in (200, 204):
                    data: dict = resp.json() if resp.content else {}
                    msg_id = str(data.get("id", ""))
                    channel = data.get("channel_id", "")
                    guild = data.get("guild_id", "@me")
                    self._consecutive_failures = 0
                    self._last_success_time = asyncio.get_event_loop().time()
                    return PublishResult(
                        status="posted",
                        channel=self.channel_name,
                        content=content,
                        post_id=msg_id,
                        url=f"https://discord.com/channels/{guild}/{channel}/{msg_id}",
                        metadata={"method": "webhook", "reconnect_attempts": attempt},
                    )
                last_error = (
                    f"HTTP {resp.status_code} — {bounded_error_body(resp.content, 200)}"
                )
            except Exception as e:  # noqa: BLE001 - catch all for reconnect policy
                last_error = f"{type(e).__name__}: {_redact_text(str(e)[:200])}"

            if attempt < self._reconnect_max_attempts:
                delay = min(
                    self._reconnect_backoff_initial * (2**attempt),
                    self._reconnect_backoff_max,
                )
                await asyncio.sleep(delay)

        self._consecutive_failures += 1
        return PublishResult(
            status="failed",
            channel=self.channel_name,
            content=content,
            error=f"Webhook POST failed after {self._reconnect_max_attempts + 1} attempts: {last_error}",
        )

    async def _api_post(self, url: str, payload: dict, content: str) -> PublishResult:
        if self._reconnect_enabled:
            return await self._api_post_with_reconnect(url, payload, content)
        resp = await self._http.post(url, headers=self._auth_headers, json=payload)
        if resp.status_code == 200:
            data = resp.json()
            msg_id = data.get("id", "")
            guild = data.get("guild_id", self._guild_id or "@me")
            return PublishResult(
                status="posted",
                channel=self.channel_name,
                content=content,
                post_id=msg_id,
                url=f"https://discord.com/channels/{guild}/{self._channel_id}/{msg_id}",
                metadata={"method": "bot_api"},
            )
        return PublishResult(
            status="failed",
            channel=self.channel_name,
            content=content,
            error=f"API POST failed: HTTP {resp.status_code} — {bounded_error_body(resp.content, 200)}",
        )

    async def _api_post_with_reconnect(
        self, url: str, payload: dict, content: str
    ) -> PublishResult:
        last_error: str | None = None
        for attempt in range(self._reconnect_max_attempts + 1):
            try:
                resp = await self._http.post(
                    url, headers=self._auth_headers, json=payload
                )
                if resp.status_code == 200:
                    data = resp.json()
                    msg_id = data.get("id", "")
                    guild = data.get("guild_id", self._guild_id or "@me")
                    self._consecutive_failures = 0
                    self._last_success_time = asyncio.get_event_loop().time()
                    return PublishResult(
                        status="posted",
                        channel=self.channel_name,
                        content=content,
                        post_id=msg_id,
                        url=f"https://discord.com/channels/{guild}/{self._channel_id}/{msg_id}",
                        metadata={"method": "bot_api", "reconnect_attempts": attempt},
                    )
                last_error = (
                    f"HTTP {resp.status_code} — {bounded_error_body(resp.content, 200)}"
                )
            except Exception as e:  # noqa: BLE001 - catch all for reconnect policy
                last_error = f"{type(e).__name__}: {_redact_text(str(e)[:200])}"

            if attempt < self._reconnect_max_attempts:
                delay = min(
                    self._reconnect_backoff_initial * (2**attempt),
                    self._reconnect_backoff_max,
                )
                await asyncio.sleep(delay)

        self._consecutive_failures += 1
        return PublishResult(
            status="failed",
            channel=self.channel_name,
            content=content,
            error=f"API POST failed after {self._reconnect_max_attempts + 1} attempts: {last_error}",
        )

    async def reply(self, target_url: str, content: str, **kwargs) -> PublishResult:
        """Reply to a Discord message using its discord.com/channels/... URL."""
        if not (self._bot_token and self._channel_id):
            return PublishResult(
                status="failed",
                channel=self.channel_name,
                content=content,
                error="Replies require DISCORD_BOT_TOKEN + DISCORD_CHANNEL_ID",
            )

        # Parse channel and message IDs from URL
        m = re.search(r"/channels/\d+/(\d+)/(\d+)$", target_url)
        channel_id = m.group(1) if m else self._channel_id
        message_id = m.group(2) if m else None

        payload: dict = {"content": content[:_CHAR_LIMIT]}
        if message_id:
            payload["message_reference"] = {"message_id": message_id}

        url = f"{_DISCORD_API}/channels/{channel_id}/messages"
        resp = await self._http.post(url, headers=self._auth_headers, json=payload)
        if resp.status_code == 200:
            data = resp.json()
            return PublishResult(
                status="posted",
                channel=self.channel_name,
                content=content,
                post_id=data.get("id"),
                metadata={"target_url": target_url, "reply_to": message_id},
            )
        return PublishResult(
            status="failed",
            channel=self.channel_name,
            content=content,
            error=f"Reply failed: HTTP {resp.status_code} — {bounded_error_body(resp.content, 200)}",
        )

    # ── Discovery ────────────────────────────────────────────

    async def get_mentions(self, **kwargs) -> list[dict]:
        """Fetch recent messages that mention the bot in the configured channel."""
        if not (self._bot_token and self._channel_id):
            console.print(
                "[yellow]Discord get_mentions: requires BOT_TOKEN + CHANNEL_ID.[/yellow]"
            )
            return []

        resp = await self._http.get(
            f"{_DISCORD_API}/channels/{self._channel_id}/messages",
            headers=self._auth_headers,
            params={"limit": 50},
        )
        if resp.status_code != 200:
            return []

        bot_id = await self._get_bot_id()
        mention_tag = f"<@{bot_id}>" if bot_id else None
        guild = self._guild_id or "@me"

        return [
            {
                "id": msg["id"],
                "author": msg["author"]["username"],
                "content": msg["content"],
                "timestamp": msg["timestamp"],
                "url": f"https://discord.com/channels/{guild}/{self._channel_id}/{msg['id']}",
            }
            for msg in resp.json()
            if mention_tag and mention_tag in msg.get("content", "")
        ]

    async def search(self, query: str, **kwargs) -> list[dict]:
        """Search recent channel messages for a keyword (client-side filter, last 100 msgs)."""
        if not (self._bot_token and self._channel_id):
            return []

        resp = await self._http.get(
            f"{_DISCORD_API}/channels/{self._channel_id}/messages",
            headers=self._auth_headers,
            params={"limit": 100},
        )
        if resp.status_code != 200:
            return []

        q = query.lower()
        return [
            {
                "id": msg["id"],
                "author": msg["author"]["username"],
                "content": msg["content"],
                "timestamp": msg["timestamp"],
            }
            for msg in resp.json()
            if q in msg.get("content", "").lower()
        ]

    # ── Analytics ────────────────────────────────────────────

    async def get_post_performance(self, content_snippet: str, **kwargs) -> dict:
        """Find a message by content snippet and return its reaction counts."""
        if not (self._bot_token and self._channel_id):
            return {"error": "Requires DISCORD_BOT_TOKEN + DISCORD_CHANNEL_ID"}

        resp = await self._http.get(
            f"{_DISCORD_API}/channels/{self._channel_id}/messages",
            headers=self._auth_headers,
            params={"limit": 100},
        )
        if resp.status_code != 200:
            return {"found": False, "error": f"HTTP {resp.status_code}"}

        snippet = content_snippet.lower()
        for msg in resp.json():
            if snippet in msg.get("content", "").lower():
                reactions = {
                    r["emoji"].get("name", "?"): r["count"]
                    for r in msg.get("reactions", [])
                }
                return {
                    "found": True,
                    "message_id": msg["id"],
                    "reactions": reactions,
                    "total_reactions": sum(reactions.values()),
                    "timestamp": msg["timestamp"],
                }
        return {"found": False}

    async def get_profile_stats(self, **kwargs) -> dict:
        """Return bot identity and guild member counts."""
        if not self._bot_token:
            return {"error": "Requires DISCORD_BOT_TOKEN"}

        bot_resp = await self._http.get(
            f"{_DISCORD_API}/users/@me", headers=self._auth_headers
        )
        if bot_resp.status_code != 200:
            return {"error": f"HTTP {bot_resp.status_code}"}

        bot = bot_resp.json()
        stats: dict = {"bot_username": bot.get("username"), "bot_id": bot.get("id")}

        if self._guild_id:
            guild_resp = await self._http.get(
                f"{_DISCORD_API}/guilds/{self._guild_id}?with_counts=true",
                headers=self._auth_headers,
            )
            if guild_resp.status_code == 200:
                guild = guild_resp.json()
                stats["guild_name"] = guild.get("name")
                stats["member_count"] = guild.get("approximate_member_count")
                stats["online_count"] = guild.get("approximate_presence_count")

        return stats

    # ── Internal helpers ──────────────────────────────────────

    async def _get_bot_id(self) -> str | None:
        if self._cached_bot_id:
            return self._cached_bot_id
        if not self._bot_token:
            return None
        resp = await self._http.get(
            f"{_DISCORD_API}/users/@me", headers=self._auth_headers
        )
        if resp.status_code == 200:
            self._cached_bot_id = resp.json()["id"]
            return self._cached_bot_id
        return None
