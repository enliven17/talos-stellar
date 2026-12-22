"""Safe quoting for SQLite identifiers that cannot be bound as parameters."""

from __future__ import annotations


def quote_identifier(name: str) -> str:
    """Return *name* as a double-quoted SQLite identifier.

    Embedded double quotes are doubled, so a table or column name read from a
    restored database or a checkpoint cannot end the identifier and inject SQL.
    NUL is rejected because SQLite would stop reading the statement there.
    """
    if "\x00" in name:
        raise ValueError("SQLite identifiers must not contain NUL characters")
    escaped = name.replace('"', '""')
    return f'"{escaped}"'
