"""Crafted SQLite identifiers must be escaped, and unreadable tables reported (#1760)."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from unittest.mock import patch

import pytest
from click.testing import CliRunner

from talos_agent.checkpoint_cli import checkpoint
from talos_agent.db import LocalDB
from talos_agent.db.retention import preview_state_retention
from talos_agent.restore import (
    RestoreStateDiff,
    StagingError,
    _table_key_map,
    compute_restore_state_diff,
    perform_restore_dry_run_sync,
)
from talos_agent.sql_identifiers import quote_identifier

# Unescaped, this closes the identifier and appends a sub-select to the query.
CRAFTED = 'x" UNION SELECT 999 --'


def _crafted_db(path: Path, rows: int) -> Path:
    conn = sqlite3.connect(path)
    conn.execute(
        f"CREATE TABLE {quote_identifier(CRAFTED)} (id INTEGER, created_at TEXT)"
    )
    conn.execute("CREATE TABLE x (id INTEGER)")
    conn.executemany(
        f"INSERT INTO {quote_identifier(CRAFTED)} VALUES (?, '2026-01-01T00:00:00Z')",
        [(i,) for i in range(rows)],
    )
    conn.commit()
    conn.close()
    return path


def _add_unreadable_table(path: Path) -> None:
    """Register a table whose module does not exist, so every query on it fails."""
    conn = sqlite3.connect(path)
    conn.execute("PRAGMA writable_schema=ON")
    conn.execute(
        "INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES "
        "('table', 'ghost', 'ghost', 0, 'CREATE VIRTUAL TABLE ghost USING no_such_module')"
    )
    conn.commit()
    conn.close()


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("loans", '"loans"'),
        ('a"b', '"a""b"'),
        ('"', '""""'),
        ("", '""'),
        ("naïve table", '"naïve table"'),
    ],
)
def test_quote_identifier(name: str, expected: str) -> None:
    assert quote_identifier(name) == expected


def test_quote_identifier_rejects_nul() -> None:
    with pytest.raises(ValueError, match="NUL"):
        quote_identifier("loans\x00")


def test_diff_counts_rows_of_a_crafted_table_name(tmp_path: Path) -> None:
    before = _crafted_db(tmp_path / "before.db", rows=1)
    after = _crafted_db(tmp_path / "after.db", rows=3)

    diff = compute_restore_state_diff(before, after)

    entry = next(t for t in diff.tables if t.table == CRAFTED)
    assert (entry.before_count, entry.after_count, entry.delta) == (1, 3, 2)
    assert diff.tables_changed == [CRAFTED]
    assert diff.tables_skipped == []


def test_key_map_escapes_crafted_column_names() -> None:
    conn = sqlite3.connect(":memory:")
    column = quote_identifier('v" FROM t --')
    conn.execute(f"CREATE TABLE t (key TEXT, {column} TEXT)")
    conn.execute("INSERT INTO t VALUES ('theme', 'dark')")
    dark = _table_key_map(conn, "t", "key")
    conn.execute(f"UPDATE t SET {column} = 'light'")

    assert set(dark) == {"theme"}
    assert _table_key_map(conn, "t", "key") != dark


def test_diff_reports_unreadable_table_as_skipped(tmp_path: Path) -> None:
    after = _crafted_db(tmp_path / "after.db", rows=2)
    _add_unreadable_table(after)

    diff = compute_restore_state_diff(None, after)

    assert diff.tables_skipped == ["ghost"]
    entry = next(t for t in diff.tables if t.table == "ghost")
    assert entry.skipped_reason == "OperationalError"
    for group in (
        diff.tables_added,
        diff.tables_removed,
        diff.tables_changed,
        diff.unchanged_tables,
    ):
        assert "ghost" not in group
    assert diff.total_rows_after == 2
    assert diff.to_dict()["tables_skipped"] == ["ghost"]


def test_cli_dry_run_lists_skipped_tables(tmp_path: Path) -> None:
    source = tmp_path / "checkpoint.json"
    source.write_text(
        json.dumps({"schema_version": 1, "agent_id": "test_agent", "tables": {}}),
        encoding="utf-8",
    )
    diff = RestoreStateDiff(tables_skipped=["ghost"])
    with (
        patch("talos_agent.db.migrations.APP_DIR", tmp_path),
        patch("talos_agent.restore.compute_restore_state_diff", return_value=diff),
    ):
        result = CliRunner().invoke(
            checkpoint,
            ["restore", "--input", str(source), "--agent", "test_agent", "--dry-run"],
        )

    assert result.exit_code == 0, result.output
    assert "Skipped tables (could not be read):\n  'ghost'" in result.output


def test_table_missing_from_active_db_is_not_skipped(tmp_path: Path) -> None:
    active = tmp_path / "active.db"
    sqlite3.connect(active).close()
    after = _crafted_db(tmp_path / "after.db", rows=2)

    diff = compute_restore_state_diff(active, after)

    assert diff.tables_skipped == []
    assert diff.tables_added == [CRAFTED]


def test_staging_rejects_crafted_checkpoint_column(tmp_path: Path) -> None:
    column = "task_name\") SELECT 'injected' --"
    with pytest.raises(StagingError, match="no column named"):
        perform_restore_dry_run_sync(
            target_db_path=tmp_path / "agent.db",
            checkpoint_input={
                "schema_version": 1,
                "agent_id": "test_agent",
                "tables": {"schedules": 1},
                "tables_data": {"schedules": [{column: "x"}]},
            },
            agent_id="test_agent",
        )


def test_retention_preview_handles_crafted_and_unreadable_tables(
    tmp_path: Path,
) -> None:
    path = _crafted_db(tmp_path / "state.db", rows=2)
    _add_unreadable_table(path)
    conn = sqlite3.connect(path)
    try:
        for cutoff in (None, "2026-02-01T00:00:00Z"):
            report = preview_state_retention(conn, cutoff_iso=cutoff)
            entry = next(t for t in report.tables if t.table == CRAFTED)
            assert (entry.total_count, entry.candidate_count) == (2, 2)
            assert entry.oldest_candidate == "2026-01-01T00:00:00Z"
            assert report.skipped_tables == {"ghost": "OperationalError"}
            assert report.to_dict()["skipped_tables"] == {"ghost": "OperationalError"}
            assert "ghost" not in {t.table for t in report.tables}
    finally:
        conn.close()


def test_retention_preview_of_a_normal_database_skips_nothing(tmp_path: Path) -> None:
    db = LocalDB(path=tmp_path / "agent.db")
    try:
        assert db.preview_retention().skipped_tables == {}
    finally:
        db.close()
