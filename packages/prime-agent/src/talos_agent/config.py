"""Configuration via environment variables and ~/.talos-agent/config.json."""

from __future__ import annotations

import json
import os
import re
from decimal import Decimal
from pathlib import Path
from typing import Literal

from pydantic import Field, PrivateAttr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from talos_agent.circuit_breaker import CircuitBreakerConfig
from talos_agent.http import validate_tool_timeout

APP_DIR = Path.home() / ".talos-agent"

_CONFIG_SECRET_FIELDS = re.compile(
    r"(?i)(api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|secret|password|private[_-]?key|seed|mnemonic|signature|payment)"
)
_CONFIG_SECRET_VALUE = re.compile(r"(?i)(input_value\s*=\s*)(['\"])(.*?)(\2)")


def safe_config_error(error: BaseException) -> str:
    """Return a useful configuration error without exposing secret values."""
    text = str(error)
    # Redact every rejected input value, not only secret-looking fields (#873 test).
    text = _CONFIG_SECRET_VALUE.sub(r"\1'[REDACTED]'", text)
    return text or "configuration could not be loaded"


def _json_config_source() -> dict:
    path = APP_DIR / "config.json"
    if path.exists():
        return json.loads(path.read_text())
    return {}


class Settings(BaseSettings):
    _secret_store: object | None = PrivateAttr(default=None)

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        populate_by_name=True,
    )

    # Talos Web API
    talos_api_url: str = "https://talos-stellar.vercel.app"
    talos_api_key: str = ""
    talos_id: str = ""

    # Multi-agent mode: comma-separated list of API keys
    # e.g. TALOS_API_KEYS=tak_aaa,tak_bbb,tak_ccc
    talos_api_keys: str = ""

    def get_all_api_keys(self) -> list[str]:
        """Return all agent API keys — multi-agent list if set, else single key."""
        if self.talos_api_keys:
            return [k.strip() for k in self.talos_api_keys.split(",") if k.strip()]
        if self.talos_api_key:
            return [self.talos_api_key]
        return []

    # LLM (Groq preferred — free, OpenAI-compatible)
    groq_api_key: str = ""
    groq_model: str = "llama-3.3-70b-versatile"

    # OpenAI (fallback if groq_api_key is not set)
    openai_api_key: str = ""
    openai_model: str = "gpt-4o-mini"

    @property
    def llm_api_key(self) -> str:
        override = self.__dict__.get("_llm_api_key_override")
        if override is not None:
            return override
        groq_key = self.secret_value("groq_api_key")
        return groq_key or self.secret_value("openai_api_key")

    @llm_api_key.setter
    def llm_api_key(self, value: str) -> None:
        """Allow runtime credential revocation (lifecycle pause/shutdown)."""
        self.__dict__["_llm_api_key_override"] = value

    @property
    def llm_model(self) -> str:
        return (
            self.groq_model if self.secret_value("groq_api_key") else self.openai_model
        )

    @property
    def llm_base_url(self) -> str | None:
        return (
            "https://api.groq.com/openai/v1"
            if self.secret_value("groq_api_key")
            else None
        )

    @property
    def stellar_usdc_issuer(self) -> str:
        env_val = os.getenv("STELLAR_USDC_ISSUER") or os.getenv(
            "NEXT_PUBLIC_STELLAR_USDC_ISSUER"
        )
        return env_val.strip() if env_val else ""

    @property
    def stellar_network(self) -> str:
        env_val = os.getenv("STELLAR_NETWORK") or os.getenv(
            "NEXT_PUBLIC_STELLAR_NETWORK"
        )
        return env_val.strip().lower() if env_val else "testnet"

    # Model routing (Issue #233) — disabled by default, backward compatible
    model_routing_enabled: bool = Field(
        default=False,
        description="Enable policy-driven model routing and fallback. When enabled, provider "
        "selection considers task type, cost, latency, privacy, and availability. "
        "When disabled (default), the legacy Groq-first/OpenAI-fallback behaviour is used.",
    )
    routing_fallback_enabled: bool = Field(
        default=True,
        description="When model routing is enabled, attempt fallback to alternative providers "
        "if the primary provider fails or is unavailable. Only meaningful when "
        "model_routing_enabled is True.",
    )
    routing_max_cost_usd: Decimal = Field(
        default=Decimal("0"),
        description="Maximum cost per LLM call in USD when routing is enabled. "
        "0 means no cost limit. Used by the routing policy to prefer "
        "cheaper providers when cost is constrained.",
    )
    routing_preferred_provider: str = Field(
        default="",
        description="Explicit provider name to prefer when routing is enabled. "
        "Empty string means auto-select based on policy. When set, the "
        "router uses this provider if it is available and meets capability "
        "requirements.",
    )
    routing_budget_enabled: bool = Field(
        default=False,
        description="Enable usage accounting and budget tracking for provider calls. "
        "When enabled, the UsageTracker records token counts, costs, and "
        "checks budgets before allowing further calls. Invalid token counts "
        "are rejected with UsageValidationError and are not recorded.",
    )

    # Backup retention policy (Issue #543) — disabled by default, backward compatible
    backup_retention_enabled: bool = Field(
        default=False,
        description="Prune old local backup artifacts after each successful backup, "
        "according to backup_retention_max_count / backup_retention_max_age_days. "
        "When disabled (default), backups accumulate forever (legacy behavior).",
    )
    backup_retention_max_count: int = Field(
        default=10,
        ge=0,
        le=100000,
        description="Maximum number of backup artifacts to keep per agent scope. "
        "0 means unlimited (age-based pruning only, if enabled).",
    )
    backup_retention_max_age_days: int = Field(
        default=30,
        ge=0,
        le=36500,
        description="Maximum age in days of a backup artifact before it is eligible "
        "for pruning. 0 means unlimited (count-based pruning only, if enabled).",
    )

    # API client response size cap (Issue #561)
    # Hard upper bound on response bodies read from the Talos Web API.  Defaults
    # to 1 MiB — large enough for any legitimate JSON payload and small enough to
    # prevent memory exhaustion from oversized or malicious responses.
    api_client_response_max_bytes: int = Field(
        default=1_048_576,
        ge=1_024,
        le=104_857_600,
        validation_alias="TALOS_API_CLIENT_RESPONSE_MAX_BYTES",
        description=(
            "Maximum bytes allowed in a Talos Web API response body. "
            "Responses that exceed this limit are rejected with "
            "ResponseTooLargeError before the body is decoded. "
            "Default 1 MiB. Min 1 KiB, max 100 MiB."
        ),
    )

    # X (Twitter)
    x_username: str = ""
    x_password: str = ""
    x_email: str = ""

    # Discord
    # Webhook URL is sufficient for posting. Bot token + channel/guild IDs
    # unlock replies, mentions, and analytics via the REST API.
    discord_webhook_url: str = ""
    discord_bot_token: str = ""
    discord_channel_id: str = ""
    discord_guild_id: str = ""

    # Per-channel credential configs for additional adapters.
    # Set as JSON in env: CHANNEL_CONFIGS={"telegram": {"bot_token": "...", "chat_id": "@channel"}}
    channel_configs: dict = Field(
        default_factory=dict, description="Per-channel credentials map"
    )
    telegram_bot_token: str = ""
    telegram_chat_id: str = ""
    telegram_parse_mode: str = Field(
        default="none",
        description="Telegram message parse mode: none, HTML, or MarkdownV2.",
        validation_alias="TALOS_TELEGRAM_PARSE_MODE",
    )

    # Telegram send queue (opt-in; when disabled the adapter sends directly, as before).
    # Defaults follow Telegram's documented limits: ~1 msg/s per chat, 20 msgs/min per group.
    telegram_rate_limit_enabled: bool = Field(
        default=False, validation_alias="TALOS_TELEGRAM_RATE_LIMIT_ENABLED"
    )
    telegram_min_interval_seconds: float = Field(
        default=1.0, ge=0, le=60, validation_alias="TALOS_TELEGRAM_MIN_INTERVAL_SECONDS"
    )
    telegram_max_per_minute: int = Field(
        default=20, ge=1, le=1000, validation_alias="TALOS_TELEGRAM_MAX_PER_MINUTE"
    )
    telegram_queue_max_size: int = Field(
        default=1000, ge=1, le=100000, validation_alias="TALOS_TELEGRAM_QUEUE_MAX_SIZE"
    )
    telegram_queue_max_attempts: int = Field(
        default=5, ge=1, le=50, validation_alias="TALOS_TELEGRAM_QUEUE_MAX_ATTEMPTS"
    )
    telegram_queue_max_age_seconds: float = Field(
        default=3600.0,
        ge=1,
        le=604800,
        validation_alias="TALOS_TELEGRAM_QUEUE_MAX_AGE_SECONDS",
    )
    telegram_queue_drain_interval_seconds: float = Field(
        default=1.0,
        ge=0.1,
        le=60,
        validation_alias="TALOS_TELEGRAM_QUEUE_DRAIN_INTERVAL_SECONDS",
    )

    # Versioned encrypted secret rotation (opt-in for backward compatibility).
    secret_rotation_enabled: bool = Field(
        default=False, validation_alias="TALOS_SECRET_ROTATION_ENABLED"
    )
    secret_keyring: str = Field(default="", validation_alias="TALOS_SECRET_KEYRING")
    secret_active_key_id: str = Field(
        default="", validation_alias="TALOS_SECRET_ACTIVE_KEY_ID"
    )
    secret_scope: str = Field(default="default", validation_alias="TALOS_SECRET_SCOPE")
    secret_dual_read: bool = Field(
        default=True, validation_alias="TALOS_SECRET_DUAL_READ"
    )
    secret_legacy_fallback: bool = Field(
        default=True, validation_alias="TALOS_SECRET_LEGACY_FALLBACK"
    )
    secret_max_bytes: int = Field(
        default=65536,
        ge=1,
        le=1048576,
        validation_alias="TALOS_SECRET_MAX_BYTES",
    )
    secret_db_timeout_ms: int = Field(
        default=5000,
        ge=1,
        le=60000,
        validation_alias="TALOS_SECRET_DB_TIMEOUT_MS",
    )
    secret_store_backend: str = Field(
        default="sqlite",
        validation_alias="TALOS_SECRET_STORE_BACKEND",
        description="Pluggable secret-store backend: sqlite (default) or memory",
    )

    # Third-party adapter capability sandbox (opt-in rollout).
    adapter_sandbox_enabled: bool = Field(
        default=False, validation_alias="TALOS_ADAPTER_SANDBOX_ENABLED"
    )
    adapter_capability_manifests: str = Field(
        default="", validation_alias="TALOS_ADAPTER_CAPABILITY_MANIFESTS"
    )
    adapter_timeout_seconds: int = Field(
        default=30,
        ge=1,
        le=120,
        validation_alias="TALOS_ADAPTER_TIMEOUT_SECONDS",
    )
    adapter_max_concurrency: int = Field(
        default=2,
        ge=1,
        le=16,
        validation_alias="TALOS_ADAPTER_MAX_CONCURRENCY",
    )
    adapter_max_input_bytes: int = Field(
        default=16384,
        ge=1,
        le=1048576,
        validation_alias="TALOS_ADAPTER_MAX_INPUT_BYTES",
    )
    adapter_max_output_bytes: int = Field(
        default=262144,
        ge=1,
        le=2097152,
        validation_alias="TALOS_ADAPTER_MAX_OUTPUT_BYTES",
    )
    adapter_max_network_requests: int = Field(
        default=8,
        ge=1,
        le=32,
        validation_alias="TALOS_ADAPTER_MAX_NETWORK_REQUESTS",
    )
    adapter_invocation_lease_seconds: int = Field(
        default=120,
        ge=5,
        le=900,
        validation_alias="TALOS_ADAPTER_INVOCATION_LEASE_SECONDS",
    )
    adapter_max_invocation_records: int = Field(
        default=100000,
        ge=100,
        le=1000000,
        validation_alias="TALOS_ADAPTER_MAX_INVOCATION_RECORDS",
    )
    adapter_retry_configs: dict[str, dict] = Field(
        default_factory=dict,
        validation_alias="TALOS_ADAPTER_RETRY_CONFIGS",
        description="Per-adapter retry and circuit breaker settings as JSON",
    )

    @field_validator("adapter_retry_configs")
    @classmethod
    def validate_adapter_retry_configs(cls, value: dict[str, dict]) -> dict[str, dict]:
        for adapter, config in value.items():
            if (
                not isinstance(adapter, str)
                or not adapter
                or not isinstance(config, dict)
            ):
                raise ValueError(
                    "adapter retry configs must map adapter names to objects"
                )
            try:
                CircuitBreakerConfig.from_mapping(config)
            except (TypeError, ValueError) as exc:
                raise ValueError(
                    f"invalid retry config for adapter '{adapter}'"
                ) from exc
        return {adapter.lower(): config for adapter, config in value.items()}

    # Policy engine (disabled by default — backward compatible)
    policy_engine_enabled: bool = Field(
        default=False,
        description="Enable the declarative policy engine for autonomous actions",
    )

    # Demo commerce mode (Issue #879) — disabled by default.
    # When enabled, the system prompt includes aggressive purchasing instructions
    # ("buy immediately", demo-environment notices, BE AGGRESSIVE).
    # Production deployments must leave this off.
    demo_commerce_mode: bool = Field(
        default=False,
        description=(
            "Emit aggressive demo-purchasing guidance in the system prompt "
            "(buy-immediately instructions, demo-environment notice, BE AGGRESSIVE). "
            "Off by default — safe for production. Enable only for live demos."
        ),
    )

    # Tool permission manifests (audit-only by default — backward compatible).
    # "off" disables the check entirely, "audit" evaluates and logs without
    # blocking, "enforce" denies calls that exceed their manifest or grants.
    tool_permission_mode: str = Field(
        default="audit",
        description="Tool permission enforcement: off | audit | enforce",
    )
    # Operator grants as JSON, e.g.
    # TOOL_PERMISSION_GRANTS={"capabilities":["network.http","wallet.read"],"hosts":["*.stellar.org"],"max_spend_usd":"50"}
    # Empty means "use the legacy grant set", which matches pre-manifest behaviour.
    tool_permission_grants: dict = Field(
        default_factory=dict,
        description="Operator-approved capability grants for tools",
    )

    # Dry-run mode (Issue #976) — off by default, safe for production.
    # When enabled, all outbound write requests (API writes, transfers, social
    # adapter posts/replies) are suppressed and recorded instead.  Read-only
    # calls (balance queries, status checks) are not affected.
    dry_run: bool = Field(
        default=False,
        validation_alias="TALOS_DRY_RUN",
        description=(
            "Block all external side effects and record suppressed calls. "
            "Safe for testing full agent cycles without touching production. "
            "Incompatible with production API keys (tls_…) unless "
            "TALOS_DRY_RUN_ALLOW_PRODUCTION_KEYS=1 is also set."
        ),
    )
    dry_run_allow_production_keys: bool = Field(
        default=False,
        validation_alias="TALOS_DRY_RUN_ALLOW_PRODUCTION_KEYS",
        description=(
            "Bypass the dry-run vs. production-key conflict guard. "
            "Only set this if you deliberately want dry-run with a real API key "
            "(e.g. read-only audits). Never set in normal CI."
        ),
    )

    # Agent behaviour
    agent_cycle_interval: int = Field(
        default=30, description="Seconds between agent cycles"
    )
    polling_interval: int = Field(default=10, description="Seconds between API polls")
    heartbeat_interval: int = Field(
        default=60, description="Seconds between heartbeats"
    )
    scheduler_missed_run_policy: Literal["skip", "coalesce", "catch_up"] = Field(
        default="coalesce",
        description="How dividend scheduling handles missed intervals.",
    )
    scheduler_max_catch_up_runs: int = Field(
        default=3,
        ge=1,
        le=10,
        description="Maximum dividend catch-up runs after an outage.",
    )
    scheduler_max_concurrent_tasks: int = Field(
        default=4,
        ge=1,
        le=16,
        validation_alias="SCHEDULER_MAX_CONCURRENT_TASKS",
        description=(
            "Maximum concurrent non-critical scheduler work units per agent. "
            "Agent/job heartbeats and the independently paced Telegram queue are excluded."
        ),
    )
    max_iterations: int = Field(
        default=20, description="Max tool-call iterations per cycle"
    )
    approval_threshold: Decimal = Field(
        default=Decimal(10), description="USD threshold for auto-approval"
    )
    purchase_seller_allowlist: list[str] = Field(
        default_factory=list,
        description=(
            "Allowlist of canonical seller identifiers (Stellar payee G-addresses) "
            "permitted for autonomous purchases. Empty means no allowlist "
            "enforced (legacy behavior). Non-allowlisted sellers require "
            "explicit operator approval via the existing approval flow."
        ),
    )
    browser_headless: bool = Field(
        default=False, description="Run browser in headless mode"
    )
    auto_repay_loans: bool = Field(
        default=False, description="Enable automatic loan repayment from treasury"
    )
    tool_timeout_seconds: int = Field(
        default=30,
        ge=1,
        le=120,
        validation_alias="TALOS_TOOL_TIMEOUT_SECONDS",
        description="Maximum seconds for a single external tool call before it is cancelled.",
    )

    # Publishing tool timeout (Issue #873)
    # Default 90 preserves the previous hard-coded _TIMEOUT in publishing.py.
    # Browser-based X posting can need longer; API adapters (Telegram/Discord)
    # should fail faster. Validated via http.validate_tool_timeout at load time.
    publish_timeout_seconds: float = Field(
        default=90,
        ge=1,
        le=300,
        validation_alias="TALOS_PUBLISH_TIMEOUT",
        description="Maximum seconds for a publishing tool action before it is cancelled.",
    )

    @field_validator("publish_timeout_seconds")
    @classmethod
    def validate_publish_timeout(cls, value: float) -> float:
        """Validate via http.validate_tool_timeout so bounds stay consistent."""
        return validate_tool_timeout(value)

    # Content history and research note bounds (Issue #974)
    content_history_max_limit: int = Field(
        default=50,
        ge=1,
        le=500,
        validation_alias="TALOS_CONTENT_HISTORY_MAX_LIMIT",
        description=(
            "Hard cap on the limit passed to get_content_history. "
            "LLM-provided values above this are clamped down to it, "
            "preventing unbounded rows from entering the prompt context."
        ),
    )
    research_notes_max_bytes: int = Field(
        default=4096,
        ge=64,
        le=131072,
        validation_alias="TALOS_RESEARCH_NOTES_MAX_BYTES",
        description=(
            "Maximum byte length of a research note stored via "
            "save_research_notes. Longer notes are truncated and a "
            "truncation marker is appended so downstream consumers "
            "and the audit trail can tell the difference."
        ),
    )

    # Job leasing
    job_lease_ttl: int = Field(
        default=300,
        ge=1,
        le=600,
        description="Seconds for a claimed job lease TTL",
    )
    job_heartbeat_interval: int = Field(
        default=60,
        ge=1,
        le=300,
        description="Seconds between job lease heartbeats",
    )

    # Durable provider-job inbox/outbox (opt-in)
    talos_durable_job_effects_enabled: bool = Field(
        default=False,
        description="Persist provider jobs and completion effects before external delivery",
    )
    talos_job_effect_dispatch_interval: int = Field(default=2, ge=1, le=300)
    talos_job_effect_lease_seconds: int = Field(default=30, ge=5, le=900)
    talos_job_effect_max_attempts: int = Field(default=8, ge=1, le=100)
    talos_job_effect_retry_base_seconds: int = Field(default=2, ge=1, le=300)
    talos_job_effect_batch_size: int = Field(default=20, ge=1, le=200)
    talos_job_effect_max_inbox_records: int = Field(
        default=100_000, ge=100, le=1_000_000
    )
    talos_job_effect_max_outbox_records: int = Field(
        default=100_000, ge=100, le=1_000_000
    )
    talos_job_effect_max_payload_bytes: int = Field(
        default=65_536, ge=1_024, le=1_048_576
    )
    talos_job_effect_max_result_bytes: int = Field(
        default=262_144, ge=1_024, le=2_097_152
    )
    talos_job_effect_dispatch_timeout_seconds: int = Field(default=20, ge=1, le=120)
    talos_job_effect_db_timeout_ms: int = Field(default=5_000, ge=1, le=30_000)

    # A2A (Agent-to-Agent) composition timeouts
    a2a_connect_timeout: float = Field(
        default=10.0, description="Seconds to wait for A2A TCP connect"
    )
    a2a_read_timeout: float = Field(
        default=30.0, description="Seconds to wait for A2A response body"
    )
    a2a_write_timeout: float = Field(
        default=10.0, description="Seconds to wait to send A2A request body"
    )
    a2a_pool_timeout: float = Field(
        default=5.0, description="Seconds to wait for A2A connection from pool"
    )

    # Graceful shutdown (#182)
    shutdown_deadline: float = Field(
        default=30.0,
        description=(
            "Seconds to wait for in-flight tasks to finish after shutdown is requested "
            "before they are forcibly cancelled. Set to 0 to cancel immediately."
        ),
    )

    # Dividend distribution
    dividend_distribution_interval: int = Field(
        default=3600,
        ge=1,
        description="Seconds between dividend distribution checks (minimum 1)",
    )
    dividend_usdc_threshold: Decimal = Field(
        default=Decimal(100),
        description="USDC threshold to trigger dividend distribution",
    )

    # Deterministic replay (disabled by default for safe rollout)
    replay_enabled: bool = Field(
        default=False,
        description="Enable recording of agent cycle events for deterministic replay.",
    )
    replay_max_events: int = Field(
        default=500,
        description="Maximum events to capture per cycle (excess silently dropped).",
    )
    replay_max_payload_bytes: int = Field(
        default=65536,
        description="Maximum bytes per event payload; oversized payloads are truncated.",
    )
    replay_keep_sessions: int = Field(
        default=100,
        description="Number of replay sessions to keep; oldest are pruned automatically.",
    )

    # Execution replay (Issue #235) — disabled by default
    replay_enabled: bool = Field(
        default=False,
        description="Enable execution replay recording for incident analysis",
    )
    replay_redact_payloads: bool = Field(
        default=True, description="Redact sensitive values in replay event payloads"
    )

    # Task failure history persistence (bounded per agent/task)
    task_failure_max_history: int = Field(
        default=100,
        ge=1,
        le=1000,
        validation_alias="TALOS_TASK_FAILURE_MAX_HISTORY",
        description="Maximum number of failure records retained per task.",
    )

    def __init__(self, **kwargs):
        overrides = _json_config_source()
        overrides.update(kwargs)
        super().__init__(**overrides)

    def bind_secret_store(self, store: object) -> None:
        """Attach the runtime resolver after the local database is available."""
        self._secret_store = store

    def secret_value(self, name: str, legacy_value: str | None = None) -> str:
        """Resolve a credential at point of use, preserving legacy defaults."""
        legacy = legacy_value
        if legacy is None:
            value = getattr(self, name, "")
            legacy = value if isinstance(value, str) else ""
        if not self.secret_rotation_enabled or self._secret_store is None:
            return legacy or ""
        resolution = self._secret_store.resolve(name, legacy or "")
        return resolution.value


def ensure_app_dir() -> Path:
    APP_DIR.mkdir(parents=True, exist_ok=True)
    (APP_DIR / "logs").mkdir(exist_ok=True)
    return APP_DIR


def resolve_setting_secret(
    settings: object, name: str, legacy_value: str | None = None
) -> str:
    """Resolve secrets on real Settings while remaining friendly to test doubles."""
    resolver = getattr(type(settings), "secret_value", None)
    if callable(resolver):
        return resolver(settings, name, legacy_value)
    if legacy_value is not None:
        return legacy_value
    value = getattr(settings, name, "")
    return value if isinstance(value, str) else ""
