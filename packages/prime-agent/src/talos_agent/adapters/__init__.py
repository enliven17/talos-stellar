"""Social channel adapters — modular publishing interface."""

from talos_agent.adapters.base import (
    BaseSocialAdapter,
    ChannelCapabilities,
    PublishResult,
)
from talos_agent.adapters.capability import (
    AdapterHTTPClient,
    AdapterCapabilityManifest,
    AdapterResourceLimits,
    AdapterSandbox,
    CapabilityDeniedError,
    NetworkRule,
)
from talos_agent.adapters.discord import DiscordAdapter, DiscordAdapterConfig
from talos_agent.adapters.health import (
    AdapterHealthReporter,
    AdapterProbe,
    AdapterState,
    BrowserSessionProbe,
    DiscordProbe,
    ErrorCategory,
    HealthReport,
    ProbeResult,
    StellarPaymentProbe,
    TelegramProbe,
    X402PaymentProbe,
    XProbe,
)
from talos_agent.adapters.mastodon import MastodonAdapter, MastodonAdapterConfig
from talos_agent.adapters.registry import (
    AdapterCapabilityConflictError,
    AdapterRecoveryQueue,
    AdapterRegistry,
    AdapterReloadPreview,
    CapabilityChange,
    DispositionResult,
    OperatorDisposition,
    UncertainPublication,
)
from talos_agent.adapters.snapshots import (
    AdapterHealthSnapshot,
    DiscordHealthSnapshot,
    MastodonHealthSnapshot,
    StellarHealthSnapshot,
    TelegramHealthSnapshot,
    X402HealthSnapshot,
    XHealthSnapshot,
)
from talos_agent.adapters.telegram import TelegramAdapter  # noqa: F401
from talos_agent.adapters.storage import (
    BaseStorageAdapter,
    LocalStorageAdapter,
    MemoryStorageAdapter,
    VerifiedCheckpointStorage,
    StorageError,
    StorageValidationError,
    StorageVerificationError,
    StorageProviderError,
)

__all__ = [
    "BaseSocialAdapter",
    "ChannelCapabilities",
    "PublishResult",
    "AdapterCapabilityConflictError",
    "AdapterRegistry",
    "AdapterRecoveryQueue",
    "AdapterReloadPreview",
    "CapabilityChange",
    "DispositionResult",
    "OperatorDisposition",
    "UncertainPublication",
    "AdapterHTTPClient",
    "AdapterCapabilityManifest",
    "AdapterResourceLimits",
    "AdapterSandbox",
    "CapabilityDeniedError",
    "NetworkRule",
    "DiscordAdapter",
    "DiscordAdapterConfig",
    "MastodonAdapter",
    "MastodonAdapterConfig",
    "TelegramAdapter",
    "TelegramAdapterConfig",
    "XAdapterConfig",
    # Health probes
    "AdapterState",
    "ErrorCategory",
    "ProbeResult",
    "AdapterProbe",
    "DiscordProbe",
    "TelegramProbe",
    "XProbe",
    "BrowserSessionProbe",
    "StellarPaymentProbe",
    "X402PaymentProbe",
    "HealthReport",
    "AdapterHealthReporter",
    # Typed adapter health snapshots
    "AdapterHealthSnapshot",
    "DiscordHealthSnapshot",
    "MastodonHealthSnapshot",
    "TelegramHealthSnapshot",
    "XHealthSnapshot",
    "StellarHealthSnapshot",
    "X402HealthSnapshot",
    # Storage adapters and coordinator
    "BaseStorageAdapter",
    "LocalStorageAdapter",
    "MemoryStorageAdapter",
    "VerifiedCheckpointStorage",
    "StorageError",
    "StorageValidationError",
    "StorageVerificationError",
    "StorageProviderError",
]
