"""Bounded, redacted schema for adapter structured-log diagnostics."""

from __future__ import annotations

import datetime
import enum
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal

if TYPE_CHECKING:
    from talos_agent.adapters.publication_intent import PublicationIntentStore
    from talos_agent.adapters.registry import AdapterRegistry

from talos_agent.response_bounds import MAX_REMOTE_ERROR_BODY_BYTES, bounded_error_body

MAX_PROVIDER_LENGTH = 64
MAX_ACCOUNT_LENGTH = 64
MAX_OPERATION_LENGTH = 64
MAX_STATUS_LENGTH = 32
MAX_ERROR_LENGTH = 256
MAX_OPERATION_ID_LENGTH = 128
MAX_CAPABILITY_LENGTH = 32
MAX_TARGET_LENGTH = 128
MAX_RESOURCE_LENGTH = 32

_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f-\x9f]")
_SAFE_LABEL = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]*$")
_SENSITIVE_KEY = re.compile(
    r"(?:token|authorization|secret|api[_-]?key|password|cookie|signature|credential|private[_-]?key|webhook)",
    re.I,
)
_INLINE_SECRET = re.compile(r"(Bearer\s+)[^\s,;]+", re.I)
_VALID_OPERATIONS = frozenset(
    {
        "post",
        "reply",
        "get_mentions",
        "search",
        "get_post_performance",
        "get_profile_stats",
        "network",
        "browser",
        "reload_preview",
        "recovery_disposition",
    }
)
_VALID_STATUSES = frozenset({"succeeded", "failed", "timed_out", "denied"})
_VALID_CAPABILITIES = frozenset(
    {
        "secret",
        "network",
        "browser",
        "browser_host",
        "filesystem_read",
        "filesystem_write",
        "tool",
        "manifest",
        "operation",
    }
)
_VALID_RESOURCES = frozenset(
    {
        "input",
        "output",
        "request",
        "network_requests",
        "network_response",
        "browser_actions",
    }
)

__all__ = [
    "MAX_REMOTE_ERROR_BODY_BYTES",
    "CapabilityEntry",
    "CapabilityReport",
    "CapabilityReporter",
    "AdapterPauseController",
    "InFlightRecord",
    "PauseReport",
    "PauseState",
    "RequiredConfig",
    "bounded_error_body",
    "safe_adapter_diagnostic_fields",
]


def _redact(value: Any, seen: set[int] | None = None) -> Any:
    """Redact sensitive keys recursively before a value is rendered or capped."""
    seen = set() if seen is None else seen
    if isinstance(value, Mapping):
        if id(value) in seen:
            return "[CYCLE]"
        seen.add(id(value))
        return {
            str(key): "[REDACTED]"
            if _SENSITIVE_KEY.search(str(key))
            else _redact(child, seen)
            for key, child in value.items()
        }
    if isinstance(value, (list, tuple, set, frozenset)):
        if id(value) in seen:
            return "[CYCLE]"
        seen.add(id(value))
        return [_redact(child, seen) for child in value]
    return (
        _INLINE_SECRET.sub(r"\1[REDACTED]", value) if isinstance(value, str) else value
    )


def _text(value: Any, maximum: int) -> str:
    """Render a redacted value as one bounded, single-line string."""
    return _CONTROL_CHARS.sub(" ", str(value))[:maximum]


def _label(value: Any, maximum: int, allowed: frozenset[str] | None = None) -> str:
    redacted = _redact(value)
    raw_text = str(redacted)
    if len(raw_text) > maximum:
        return "unknown"
    text = _text(redacted, maximum)
    return (
        text
        if _SAFE_LABEL.fullmatch(text) and (allowed is None or text in allowed)
        else "unknown"
    )


def safe_adapter_diagnostic_fields(**fields: Any) -> dict[str, Any]:
    """Return only documented, bounded adapter-log fields.

    Unknown fields are dropped. Redaction always occurs before control-character
    replacement and truncation.
    """
    result: dict[str, Any] = {}
    if "adapter" in fields or "provider" in fields:
        provider_val = (
            fields.get("adapter")
            if fields.get("adapter") is not None
            else fields.get("provider")
        )
        result["adapter"] = _label(provider_val, MAX_PROVIDER_LENGTH)
    account_val = (
        fields.get("account")
        if fields.get("account") is not None
        else fields.get("remote_account")
    )
    if account_val is None:
        account_val = fields.get("account_id")
    if account_val is not None:
        result["account"] = _label(account_val, MAX_ACCOUNT_LENGTH)
    if "operation" in fields:
        result["operation"] = _label(
            fields["operation"], MAX_OPERATION_LENGTH, _VALID_OPERATIONS
        )
    if fields.get("operation_id") is not None:
        result["operation_id"] = _label(fields["operation_id"], MAX_OPERATION_ID_LENGTH)
    if "outcome" in fields or "status" in fields:
        result["outcome"] = _label(
            fields.get("outcome", fields.get("status")),
            MAX_STATUS_LENGTH,
            _VALID_STATUSES,
        )
    if "error_type" in fields:
        result["error_type"] = _label(fields["error_type"], MAX_ERROR_LENGTH)
    if "error" in fields:
        result["error"] = _text(_redact(fields["error"]), MAX_ERROR_LENGTH)
    if "capability" in fields:
        result["capability"] = _label(
            fields["capability"], MAX_CAPABILITY_LENGTH, _VALID_CAPABILITIES
        )
    if "target" in fields:
        result["target"] = _text(_redact(fields["target"]), MAX_TARGET_LENGTH)
    if "resource" in fields:
        result["resource"] = _label(
            fields["resource"], MAX_RESOURCE_LENGTH, _VALID_RESOURCES
        )
    duration = fields.get("duration_ms")
    if isinstance(duration, (int, float)) and not isinstance(duration, bool):
        result["duration_ms"] = max(0, min(round(duration, 2), 3_600_000))
    if "valid" in fields and isinstance(fields["valid"], bool):
        result["valid"] = fields["valid"]
    if "has_changes" in fields and isinstance(fields["has_changes"], bool):
        result["has_changes"] = fields["has_changes"]
    if "added_channels" in fields and isinstance(
        fields["added_channels"], (list, tuple, set, frozenset)
    ):
        result["added_channels"] = [
            _label(c, MAX_PROVIDER_LENGTH) for c in fields["added_channels"]
        ][:32]
    if "removed_channels" in fields and isinstance(
        fields["removed_channels"], (list, tuple, set, frozenset)
    ):
        result["removed_channels"] = [
            _label(c, MAX_PROVIDER_LENGTH) for c in fields["removed_channels"]
        ][:32]
    if "modified_channels" in fields and isinstance(
        fields["modified_channels"], (list, tuple, set, frozenset)
    ):
        result["modified_channels"] = [
            _label(c, MAX_PROVIDER_LENGTH) for c in fields["modified_channels"]
        ][:32]
    if "affected_scheduled_tasks" in fields and isinstance(
        fields["affected_scheduled_tasks"], (list, tuple, set, frozenset)
    ):
        result["affected_scheduled_tasks"] = [
            _label(t, MAX_OPERATION_LENGTH) for t in fields["affected_scheduled_tasks"]
        ][:32]
    if "disposition" in fields:
        result["disposition"] = _label(fields["disposition"], MAX_STATUS_LENGTH)
    if "action" in fields:
        result["action"] = _label(fields["action"], MAX_OPERATION_LENGTH)
    if "safe_actions" in fields and isinstance(
        fields["safe_actions"], (list, tuple, set, frozenset)
    ):
        result["safe_actions"] = [
            _label(a, MAX_OPERATION_LENGTH) for a in fields["safe_actions"]
        ][:32]
    if (
        "uncertain_count" in fields
        and isinstance(fields["uncertain_count"], int)
        and not isinstance(fields["uncertain_count"], bool)
    ):
        result["uncertain_count"] = max(0, min(fields["uncertain_count"], 1_000_000))
    return result


# ── Publication intent reconciliation (#1458) ────────────────────────────────
#
# Runs at startup, before any new publish is attempted. Reads every ``pending``
# intent from the store, asks the transport what it knows about each, and
# writes the outcome back. The three possible outcomes mirror
# ``PublicationIntentStatus``: ``confirmed`` (transport has it), ``rejected``
# (transport refused it), ``unknown`` (no answer within the reconcile window —
# HELD forever, never auto-resent).
#
# This is additive: ``safe_adapter_diagnostic_fields`` and its constants are
# unchanged, and no existing diagnostic output shape is modified.


def reconcile_pending_intents(
    *,
    intent_store: "PublicationIntentStore",
    transport_lookup,  # Callable[[str], str | None]
    now_iso: str | None = None,
    max_age_seconds: int = 15 * 60,
) -> dict[str, int]:
    """Reconcile every ``pending`` publication intent against the transport.

    Parameters
    ----------
    intent_store:
        The :class:`PublicationIntentStore` to read from and write back to.
    transport_lookup:
        Called once per pending intent with its ``action_id``. Returns
        ``"confirmed"`` / ``"rejected"`` if the transport has a definitive
        answer, ``None`` if it does not (yet).
    now_iso:
        Current time as ISO string; defaults to UTC now. Provided so tests can
        assert the ``resolved_at`` field deterministically.
    max_age_seconds:
        Pending intents older than this with no transport answer are marked
        ``unknown``. Held forever, never auto-resent.

    Returns
    -------
    dict[str, int]
        Counts by final status — ``{"confirmed": N, "rejected": N, "unknown": N,
        "still_pending": N}``. Does not include intents that were already
        ``confirmed`` or ``rejected`` before this call.
    """
    from datetime import datetime, timezone

    from talos_agent.adapters.publication_intent import PublicationIntentStatus

    now_iso = now_iso or datetime.now(timezone.utc).isoformat(timespec="microseconds")
    now = datetime.fromisoformat(now_iso)
    counts = {"confirmed": 0, "rejected": 0, "unknown": 0, "still_pending": 0}

    for intent in intent_store.list_by_status(PublicationIntentStatus.PENDING):
        answer = transport_lookup(intent.action_id)
        if answer == "confirmed":
            intent.status = PublicationIntentStatus.CONFIRMED
            intent.resolved_at = now_iso
            intent_store.write(intent)
            counts["confirmed"] += 1
            continue
        if answer == "rejected":
            intent.status = PublicationIntentStatus.REJECTED
            intent.resolved_at = now_iso
            intent.last_error = intent.last_error or "transport reported rejection"
            intent_store.write(intent)
            counts["rejected"] += 1
            continue

        # No definitive answer. Past the window → unknown (held); inside → leave
        # pending so a later pass can reconcile again.
        try:
            created = datetime.fromisoformat(intent.created_at)
        except ValueError:
            created = now
        age = (now - created).total_seconds()
        if age >= max_age_seconds:
            intent.status = PublicationIntentStatus.UNKNOWN
            intent.resolved_at = now_iso
            intent.last_error = "reconcile window elapsed with no transport answer"
            intent_store.write(intent)
            counts["unknown"] += 1
        else:
            counts["still_pending"] += 1

    return counts


# ── Required-configuration descriptor ────────────────────────────────────────


@dataclass
class RequiredConfig:
    """Describes the environment variables an adapter needs to be functional."""

    env_vars: list[str] = field(default_factory=list)
    """Names of required environment variables (e.g. ``["DISCORD_WEBHOOK_URL"]``)."""

    optional_vars: list[str] = field(default_factory=list)
    """Names of optional variables that unlock additional features."""

    def to_dict(self) -> dict:
        return {
            "env_vars": self.env_vars,
            "optional_vars": self.optional_vars,
        }


# ── Per-adapter capability entry ──────────────────────────────────────────────


@dataclass
class CapabilityEntry:
    """Capability negotiation result for one adapter."""

    adapter: str
    """Canonical adapter name."""

    supported_operations: list[str] = field(default_factory=list)
    """Operations this adapter can perform (e.g. ``["post", "reply", "search"]``)."""

    required_config: RequiredConfig = field(default_factory=RequiredConfig)
    """What configuration the adapter needs."""

    available_for_autonomous_use: bool = False
    """``True`` only when the adapter is fully configured and safe to include in
    autonomous tool selection."""

    detail: str = ""
    """Human-readable explanation of the availability decision."""

    def to_dict(self) -> dict:
        return {
            "adapter": self.adapter,
            "supported_operations": self.supported_operations,
            "required_config": self.required_config.to_dict(),
            "available_for_autonomous_use": self.available_for_autonomous_use,
            "detail": self.detail,
        }


# ── Aggregate capability report ───────────────────────────────────────────────


@dataclass
class CapabilityReport:
    """Capability negotiation report across all registered adapters."""

    available: dict[str, CapabilityEntry] = field(default_factory=dict)
    """Adapters whose capabilities may be used by autonomous tool selection."""

    unavailable: dict[str, CapabilityEntry] = field(default_factory=dict)
    """Adapters that are registered but cannot be used autonomously."""

    generated_at: datetime.datetime = field(
        default_factory=lambda: datetime.datetime.now(datetime.timezone.utc)
    )

    def to_dict(self) -> dict:
        return {
            "available": {k: v.to_dict() for k, v in self.available.items()},
            "unavailable": {k: v.to_dict() for k, v in self.unavailable.items()},
            "generated_at": self.generated_at.isoformat(),
        }


# ── Per-adapter negotiation functions ────────────────────────────────────────


def _discord_entry(adapter) -> CapabilityEntry:
    """Build a :class:`CapabilityEntry` for a DiscordAdapter instance."""
    has_webhook = bool(getattr(adapter, "_webhook_url", ""))
    has_token = bool(getattr(adapter, "_bot_token", ""))
    has_channel = bool(getattr(adapter, "_channel_id", ""))
    configured = has_webhook or (has_token and has_channel)

    ops = ["post"]
    if has_token and has_channel:
        ops += [
            "reply",
            "get_mentions",
            "search",
            "get_post_performance",
            "get_profile_stats",
        ]

    req = RequiredConfig(
        env_vars=["DISCORD_WEBHOOK_URL"],
        optional_vars=["DISCORD_BOT_TOKEN", "DISCORD_CHANNEL_ID", "DISCORD_GUILD_ID"],
    )

    if configured:
        detail = (
            "webhook configured" if has_webhook else "bot token + channel ID configured"
        )
    else:
        detail = (
            "Not configured. Set DISCORD_WEBHOOK_URL or "
            "DISCORD_BOT_TOKEN + DISCORD_CHANNEL_ID."
        )

    return CapabilityEntry(
        adapter=adapter.channel_name,
        supported_operations=ops if configured else [],
        required_config=req,
        available_for_autonomous_use=configured,
        detail=detail,
    )


def _telegram_entry(adapter) -> CapabilityEntry:
    """Build a :class:`CapabilityEntry` for a TelegramAdapter instance."""
    has_token = bool(getattr(adapter, "_bot_token", ""))
    has_chat = bool(getattr(adapter, "_chat_id", ""))
    configured = has_token and has_chat

    ops = ["post", "reply"] if configured else []

    req = RequiredConfig(
        env_vars=["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"],
        optional_vars=[],
    )

    detail = (
        "bot token and chat ID configured"
        if configured
        else "Not configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID."
    )

    return CapabilityEntry(
        adapter=adapter.channel_name,
        supported_operations=ops,
        required_config=req,
        available_for_autonomous_use=configured,
        detail=detail,
    )


def _x_entry(adapter) -> CapabilityEntry:
    """Build a :class:`CapabilityEntry` for an XAdapter instance."""
    settings = getattr(adapter, "_settings", None)
    has_username = bool(getattr(settings, "x_username", ""))
    has_password = bool(getattr(settings, "x_password", ""))
    configured = has_username and has_password

    ops = [
        "post",
        "reply",
        "get_mentions",
        "search",
        "get_post_performance",
        "get_profile_stats",
    ]

    req = RequiredConfig(
        env_vars=["X_USERNAME", "X_PASSWORD"],
        optional_vars=["X_EMAIL"],
    )

    detail = (
        "X credentials configured"
        if configured
        else "Not configured. Set X_USERNAME and X_PASSWORD."
    )

    return CapabilityEntry(
        adapter=adapter.channel_name,
        supported_operations=ops if configured else [],
        required_config=req,
        available_for_autonomous_use=configured,
        detail=detail,
    )


# ── Reporter ──────────────────────────────────────────────────────────────────

_ENTRY_BUILDERS = {
    "discord": _discord_entry,
    "telegram": _telegram_entry,
    "x": _x_entry,
}


class CapabilityReporter:
    """Builds a :class:`CapabilityReport` from an :class:`AdapterRegistry`.

    Adapters whose capabilities are unavailable are kept out of the
    ``available`` set so that autonomous tool selection never attempts to call
    them.

    Parameters
    ----------
    registry:
        The :class:`~talos_agent.adapters.registry.AdapterRegistry` to inspect.
    """

    def __init__(self, registry: "AdapterRegistry") -> None:
        self._registry = registry

    def report(self) -> CapabilityReport:
        """Return the current :class:`CapabilityReport` for all registered adapters."""
        available: dict[str, CapabilityEntry] = {}
        unavailable: dict[str, CapabilityEntry] = {}

        for key, adapter in self._registry._adapters.items():
            builder = _ENTRY_BUILDERS.get(key)
            if builder is not None:
                entry = builder(adapter)
            else:
                # Unknown adapter type — build a generic entry from capabilities
                entry = _generic_entry(adapter)

            if entry.available_for_autonomous_use:
                available[entry.adapter] = entry
            else:
                unavailable[entry.adapter] = entry

        return CapabilityReport(available=available, unavailable=unavailable)


def _generic_entry(adapter) -> CapabilityEntry:
    """Fallback entry builder for adapter types not explicitly handled."""
    try:
        caps = adapter.get_capabilities()
        ops = ["post", "reply"]
        if getattr(caps, "supports_search", False):
            ops.append("search")
        if getattr(caps, "supports_analytics", False):
            ops += ["get_post_performance", "get_profile_stats"]
        available = True
        detail = "adapter registered"
    except Exception as exc:
        ops = []
        available = False
        detail = f"Could not inspect capabilities: {exc}"

    return CapabilityEntry(
        adapter=adapter.channel_name,
        supported_operations=ops,
        required_config=RequiredConfig(),
        available_for_autonomous_use=available,
        detail=detail,
    )


# ── Pause state ──────────────────────────────────────────────────────────────


class PauseState(str, enum.Enum):
    """Operational state of a single adapter's publication pipeline."""

    RUNNING = "running"
    PAUSED = "paused"


# ── In-flight record ──────────────────────────────────────────���──────────────


@dataclass
class InFlightRecord:
    """Tracks a single send that was started before or during a pause."""

    send_id: str
    """Caller-supplied identifier for this send (e.g. a job or message ID)."""

    started_at: datetime.datetime = field(
        default_factory=lambda: datetime.datetime.now(datetime.timezone.utc)
    )
    """UTC timestamp of when the send was recorded."""

    outcome: str | None = None
    """Final outcome once known: ``"posted"``, ``"failed"``, or ``"pending"``."""

    resolved_at: datetime.datetime | None = None
    """UTC timestamp set when :meth:`AdapterPauseController.resolve_in_flight` is called."""

    def to_dict(self) -> dict:
        d: dict = {
            "send_id": self.send_id,
            "started_at": self.started_at.isoformat(),
            "outcome": self.outcome,
        }
        if self.resolved_at is not None:
            d["resolved_at"] = self.resolved_at.isoformat()
        return d


# ── Pause report ─────────────────────────────────────────────────────────────


@dataclass
class PauseReport:
    """Snapshot of one adapter's pause state and its unresolved in-flight sends."""

    adapter: str
    """Canonical adapter name (case-insensitive normalised to lower-case)."""

    paused: bool
    """``True`` when new publications are suppressed."""

    in_flight: list[InFlightRecord] = field(default_factory=list)
    """All tracked sends, including resolved ones."""

    generated_at: datetime.datetime = field(
        default_factory=lambda: datetime.datetime.now(datetime.timezone.utc)
    )

    def to_dict(self) -> dict:
        return {
            "adapter": self.adapter,
            "paused": self.paused,
            "in_flight": [r.to_dict() for r in self.in_flight],
            "generated_at": self.generated_at.isoformat(),
        }


# ── Controller ───────────────────────────────────────────────────────────────


class AdapterPauseController:
    """Manages per-adapter pause state and in-flight outcome tracking.

    All operations are synchronous and in-process only — no I/O is performed.
    Thread safety is left to the caller; the agent loop is single-threaded.
    """

    def __init__(self) -> None:
        self._states: dict[str, PauseState] = {}
        self._in_flight: dict[str, dict[str, InFlightRecord]] = {}

    # ── Pause control ────────────────────────────────────────

    def pause(self, adapter: str) -> None:
        """Pause new publications for *adapter*.

        Unrelated adapters are not affected.  Calling pause on an already-paused
        adapter is a no-op.
        """
        self._states[adapter.lower()] = PauseState.PAUSED

    def resume(self, adapter: str) -> None:
        """Resume publications for *adapter*."""
        self._states[adapter.lower()] = PauseState.RUNNING

    def is_paused(self, adapter: str) -> bool:
        """Return ``True`` if *adapter* is currently paused."""
        return self._states.get(adapter.lower()) == PauseState.PAUSED

    def state(self, adapter: str) -> PauseState:
        """Return the current :class:`PauseState` for *adapter*."""
        return self._states.get(adapter.lower(), PauseState.RUNNING)

    def all_states(self) -> dict[str, str]:
        """Return a mapping of adapter name → state value for every tracked adapter."""
        return {name: s.value for name, s in self._states.items()}

    # ── In-flight tracking ───────────────────────────────────

    def record_in_flight(self, adapter: str, send_id: str) -> InFlightRecord:
        """Record a send that was started when the adapter may be pausing.

        Parameters
        ----------
        adapter:
            Canonical adapter name (case-insensitive).
        send_id:
            Caller-supplied identifier for this send.  Must be unique per adapter.

        Returns
        -------
        InFlightRecord
            The newly created record.
        """
        key = adapter.lower()
        if key not in self._in_flight:
            self._in_flight[key] = {}
        record = InFlightRecord(send_id=send_id)
        self._in_flight[key][send_id] = record
        return record

    def resolve_in_flight(
        self,
        adapter: str,
        send_id: str,
        outcome: Literal["posted", "failed", "pending"],
    ) -> InFlightRecord | None:
        """Set the final outcome for a previously recorded in-flight send.

        Returns the updated :class:`InFlightRecord`, or ``None`` if *send_id*
        was never registered for *adapter*.
        """
        key = adapter.lower()
        record = self._in_flight.get(key, {}).get(send_id)
        if record is None:
            return None
        record.outcome = outcome
        record.resolved_at = datetime.datetime.now(datetime.timezone.utc)
        return record

    def in_flight_report(self, adapter: str) -> PauseReport:
        """Return a :class:`PauseReport` for *adapter*.

        The report includes every tracked in-flight record (resolved or not)
        and the current pause state.  Adapters with no registered in-flight
        sends return an empty list.
        """
        key = adapter.lower()
        records = list(self._in_flight.get(key, {}).values())
        return PauseReport(
            adapter=key,
            paused=self.is_paused(key),
            in_flight=records,
        )

    def uncertain_sends(self, adapter: str) -> list[InFlightRecord]:
        """Return in-flight records whose outcome has not been resolved yet.

        These are sends that were in-progress when a pause was issued and whose
        final delivery status is still unknown.
        """
        key = adapter.lower()
        return [r for r in self._in_flight.get(key, {}).values() if r.outcome is None]
