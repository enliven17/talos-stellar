"""Deterministic execution replay for incident analysis.

Two generations live here: the original recorder/runner API from #235
(``replay.session``) used by the scheduler, and the capture/stub/divergence
pipeline added in #1098. The top-level ``ReplayEvent`` is the #235 one; the
#1098 event type is ``replay.capture.ReplayEvent``.
"""

from talos_agent.replay.capture import CaptureConfig, EventCapture
from talos_agent.replay.divergence import DivergenceReport, check_divergence
from talos_agent.replay.redact import REDACTED, redact
from talos_agent.replay.runner import replay_cycle
from talos_agent.replay.session import (
    ReplayEvent,
    ReplayRecorder,
    ReplayResult,
    ReplayRunner,
    ReplaySession,
    deserialize_session,
    load_session_from_db,
    redact_payload,
    serialize_session,
)
from talos_agent.replay.store import ReplayStore
from talos_agent.replay.stubs import StubRegistry, run_with_stubs

__all__ = [
    "REDACTED",
    "CaptureConfig",
    "DivergenceReport",
    "EventCapture",
    "ReplayEvent",
    "ReplayRecorder",
    "ReplayResult",
    "ReplayRunner",
    "ReplaySession",
    "ReplayStore",
    "StubRegistry",
    "check_divergence",
    "deserialize_session",
    "load_session_from_db",
    "redact",
    "redact_payload",
    "replay_cycle",
    "run_with_stubs",
    "serialize_session",
]
