"""Redacted local state export for support investigations.

Every field is read through an explicit allow-list: ids, counts, statuses,
sums and a fixed set of loan columns. Payloads, content text, config values,
descriptions, insights, loan purpose and repayment address are never
selected, so they cannot leak into the export.
"""

from __future__ import annotations

import sqlite3
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone

# Tables whose row counts are reported. Names are constants, never user input.
EXPORT_COUNTED_TABLES: tuple[str, ...] = (
    "activity_log",
    "content_history",
    "commerce_queue",
    "approval_cache",
    "spending_log",
    "talos_config",
    "playbooks",
    "strategy_learnings",
    "audience_insights",
    "loans",
    "retry_state",
)

# Loan columns safe to share; purpose and repayment_address are deliberately absent.
EXPORT_LOAN_COLUMNS: tuple[str, ...] = ("id", "platform", "amount", "status", "due_date")


@dataclass(frozen=True)
class RedactedStateExport:
    schema_version: int
    table_counts: dict[str, int]
    commerce_job_ids: list[str]
    commerce_statuses: dict[str, int]
    approval_ids: list[str]
    approval_statuses: dict[str, int]
    spending_total_usdc: float
    loan_summary: list[dict]
    retry_task_names: list[str]
    retry_attempt_counts: dict[str, int]
    generated_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))

    def to_dict(self) -> dict:
        return {**asdict(self), "generated_at": self.generated_at.isoformat()}


def _status_counts(conn: sqlite3.Connection, table: str) -> dict[str, int]:
    rows = conn.execute(f"SELECT status, COUNT(*) FROM {table} GROUP BY status").fetchall()
    return {row[0]: int(row[1]) for row in rows}


def build_redacted_export(conn: sqlite3.Connection) -> RedactedStateExport:
    retry_rows = conn.execute(
        "SELECT task_name, attempt_count FROM retry_state ORDER BY task_name"
    ).fetchall()
    loan_rows = conn.execute(
        f"SELECT {', '.join(EXPORT_LOAN_COLUMNS)} FROM loans ORDER BY id"
    ).fetchall()
    return RedactedStateExport(
        schema_version=int(conn.execute("PRAGMA user_version;").fetchone()[0]),
        table_counts={
            t: int(conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0])
            for t in EXPORT_COUNTED_TABLES
        },
        commerce_job_ids=[
            r[0] for r in conn.execute("SELECT job_id FROM commerce_queue ORDER BY id")
        ],
        commerce_statuses=_status_counts(conn, "commerce_queue"),
        approval_ids=[
            r[0] for r in conn.execute("SELECT approval_id FROM approval_cache ORDER BY id")
        ],
        approval_statuses=_status_counts(conn, "approval_cache"),
        spending_total_usdc=float(
            conn.execute(
                "SELECT COALESCE(SUM(amount), 0) FROM spending_log WHERE currency = 'USDC'"
            ).fetchone()[0]
        ),
        loan_summary=[dict(zip(EXPORT_LOAN_COLUMNS, tuple(r))) for r in loan_rows],
        retry_task_names=[r[0] for r in retry_rows],
        retry_attempt_counts={r[0]: int(r[1]) for r in retry_rows},
    )
