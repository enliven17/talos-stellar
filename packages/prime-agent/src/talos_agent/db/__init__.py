"""Database package — per-domain repositories behind a LocalDB façade.

All names that callers previously imported from ``talos_agent.db`` are
re-exported here so existing code continues to work unchanged.
"""

from __future__ import annotations

from talos_agent.config import APP_DIR
from talos_agent.db.facade import DbFacade, LocalDB
from talos_agent.db.redacted_export import RedactedStateExport
from talos_agent.db.migrations import (
    DB_PATH,
    _MIGRATIONS,
    get_db_path,
    normalize_playbook_name,
    run_migrations,
)
from talos_agent.db.repos import (
    ActivityRepo,
    CommerceRepo,
    ConfigRepo,
    ContentRepo,
    CyclesRepo,
    DividendRepo,
    JobsRepo,
    LearningsRepo,
    LoanRepo,
    ReplayRepo,
    RetryRepo,
    SpendingRepo,
)
from talos_agent.db.retention import (
    RecordClass,
    StateRetentionPreviewReport,
    TableRetentionPreview,
    preview_state_retention,
    preview_table_retention,
)
from talos_agent.db.repos.retry import normalize_error_code

__all__ = [
    # Config
    "APP_DIR",
    # Façade
    "APP_DIR",
    "LocalDB",
    "DbFacade",
    "RedactedStateExport",
    # Migrations
    "DB_PATH",
    "_MIGRATIONS",
    "get_db_path",
    "normalize_playbook_name",
    "normalize_error_code",
    "run_migrations",
    # Repositories
    "ActivityRepo",
    "CommerceRepo",
    "ConfigRepo",
    "ContentRepo",
    "CyclesRepo",
    "DividendRepo",
    "JobsRepo",
    "LearningsRepo",
    "LoanRepo",
    "ReplayRepo",
    "RetryRepo",
    "SpendingRepo",
    # Retention Preview (#1451)
    "RecordClass",
    "StateRetentionPreviewReport",
    "TableRetentionPreview",
    "preview_state_retention",
    "preview_table_retention",
]
