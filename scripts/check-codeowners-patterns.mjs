#!/usr/bin/env node
/**
 * check-codeowners-patterns.mjs
 *
 * Offline gate for stale CODEOWNERS patterns. After files move or are renamed,
 * a pattern can silently stop matching anything; reviewers then never get the
 * owner they expect. This check compares every pattern in `.github/CODEOWNERS`
 * with the tracked tree (`git ls-files`) and reports patterns that match no
 * tracked path. It needs no network access and no dependencies.
 *
 * Usage:
 *   node scripts/check-codeowners-patterns.mjs
 *   node scripts/check-codeowners-patterns.mjs --json
 *   node scripts/check-codeowners-patterns.mjs --root path/to/checkout
 *   node scripts/check-codeowners-patterns.mjs --codeowners path/to/CODEOWNERS
 *   pnpm codeowners:check
 *
 * Exit codes:
 *   0 - every pattern matches at least one tracked file
 *   1 - at least one pattern matches no tracked file
 *   2 - usage error, or the CODEOWNERS/tracked tree could not be read
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Parse CODEOWNERS lines into patterns with their source line and owners. */
export function parseCodeowners(text) {
  const entries = [];
  const lines = String(text).split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line || line.startsWith("#")) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    if (!pattern) continue;
    entries.push({ line: index + 1, pattern, owners });
  }
  return entries;
}

/**
 * Translate one gitignore-style CODEOWNERS pattern into a RegExp.
 *
 * - a leading `/` or any interior `/` anchors the match to the repository root
 * - a pattern without `/` matches any path segment (basename match)
 * - a trailing `/` matches a directory and everything beneath it
 * - `**` spans directories, `*` and `?` do not, `[abc]` is a character class
 */
export function patternToRegExp(pattern) {
  let source = String(pattern);
  const anchored = source.startsWith("/") || source.includes("/");
  if (source.startsWith("/")) source = source.slice(1);

  const directoryOnly = source.endsWith("/");
  if (directoryOnly) source = source.slice(0, -1);

  let body = "";
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];

    if (char === "\\") {
      const next = source[index + 1];
      if (next !== undefined) {
        body += escapeRegExp(next);
        index += 1;
      } else {
        body += "\\\\";
      }
      continue;
    }

    if (char === "*") {
      if (source[index + 1] === "*") {
        index += 1;
        if (source[index + 1] === "/") {
          index += 1;
          body += "(?:[^/]+/)*";
        } else {
          body += ".*";
        }
      } else {
        body += "[^/]*";
      }
      continue;
    }

    if (char === "?") {
      body += "[^/]";
      continue;
    }

    if (char === "[") {
      const end = source.indexOf("]", index + 1);
      if (end > index + 1) {
        let group = source.slice(index + 1, end).replace(/\\/g, "\\\\");
        if (group.startsWith("!")) group = `^${group.slice(1)}`;
        body += `[${group}]`;
        index = end;
        continue;
      }
    }

    body += escapeRegExp(char);
  }

  if (directoryOnly) body += "(?:/.*)?";
  return anchored ? new RegExp(`^${body}$`) : new RegExp(`(?:^|/)${body}$`);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when a CODEOWNERS pattern selects the given repository-relative path. */
export function matchesPattern(pattern, path) {
  const normalized = String(path).replace(/\\/g, "/").replace(/^\.\//, "");
  return patternToRegExp(pattern).test(normalized);
}

/** Returns patterns that do not match any tracked path, in file order. */
export function findUnmatchedPatterns(entries, trackedPaths) {
  const paths = trackedPaths.map((path) =>
    String(path).replace(/\\/g, "/").replace(/^\.\//, ""),
  );
  return entries.filter(
    (entry) => !paths.some((path) => matchesPattern(entry.pattern, path)),
  );
}

/** Read tracked paths without network access. */
export function readTrackedPaths(root, run = defaultRun) {
  const result = run("git", ["-C", root, "ls-files", "-z"]);
  if (typeof result !== "string") return { ok: false, error: "git ls-files produced no output" };
  return {
    ok: true,
    paths: result.split("\0").filter((path) => path.length > 0),
  };
}

function defaultRun(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      (result.stderr || "").trim() || `${command} exited with status ${result.status}`,
    );
  }
  return result.stdout;
}

export function formatReport({ checkedPatterns, trackedPaths, unmatched }) {
  if (unmatched.length === 0) {
    return `✓ All ${checkedPatterns} CODEOWNERS pattern${checkedPatterns === 1 ? "" : "s"} ` +
      `match at least one of ${trackedPaths} tracked path${trackedPaths === 1 ? "" : "s"}.`;
  }

  const lines = [
    `✗ ${unmatched.length} CODEOWNERS pattern${unmatched.length === 1 ? "" : "s"} match no tracked file:`,
  ];
  for (const entry of unmatched) {
    lines.push(`  line ${entry.line}: ${entry.pattern} (${entry.owners.join(" ") || "no owners"})`);
  }
  lines.push(
    "  Update or remove the pattern, or rename the tracked file it was meant to protect.",
  );
  return lines.join("\n");
}

/** Structured finding used by the doctor command. */
export function codeownersFinding({ root = REPO_ROOT, readFile = readFileSync, run = defaultRun } = {}) {
  const codeownersPath = resolve(root, ".github/CODEOWNERS");
  let text;
  try {
    text = readFile(codeownersPath, "utf8");
  } catch {
    return {
      id: "codeowners",
      name: "CODEOWNERS patterns",
      ok: true,
      severity: "info",
      code: "not_applicable",
      expected: "all patterns match a tracked file when CODEOWNERS exists",
      observed: "no CODEOWNERS file",
      message: "CODEOWNERS not present; pattern check skipped",
    };
  }

  const entries = parseCodeowners(text);
  const tracked = readTrackedPaths(root, run);
  if (!tracked.ok) {
    return {
      id: "codeowners",
      name: "CODEOWNERS patterns",
      ok: true,
      severity: "warning",
      code: "check_unavailable",
      expected: "all patterns match a tracked file",
      observed: "tracked tree unavailable",
      message: `CODEOWNERS pattern check skipped: ${tracked.error}`,
    };
  }

  const unmatched = findUnmatchedPatterns(entries, tracked.paths);
  return {
    id: "codeowners",
    name: "CODEOWNERS patterns",
    ok: unmatched.length === 0,
    severity: unmatched.length === 0 ? "info" : "error",
    code: unmatched.length === 0 ? "ok" : "unmatched_patterns",
    expected: "all patterns match a tracked file",
    observed: unmatched.length === 0
      ? `${entries.length} matched`
      : `${unmatched.length} unmatched: ${unmatched.map((entry) => entry.pattern).join(", ")}`,
    message: formatReport({
      checkedPatterns: entries.length,
      trackedPaths: tracked.paths.length,
      unmatched,
    }),
  };
}

function usage(message) {
  if (message) console.error(`error: ${message}`);
  console.error(
    "usage: node scripts/check-codeowners-patterns.mjs [--json] [--root <dir>] [--codeowners <file>]",
  );
  console.error("  --json              print a machine-readable report");
  console.error("  --root <dir>        checkout to inspect (default: repository root)");
  console.error("  --codeowners <file> CODEOWNERS file (default: <root>/.github/CODEOWNERS)");
  process.exit(2);
}

function parseArgs(argv) {
  const options = { json: false, root: REPO_ROOT, codeowners: null };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--json") {
      options.json = true;
    } else if (argument === "--root" || argument === "--codeowners") {
      const value = argv[index + 1];
      if (!value) usage(`${argument} requires a value`);
      options[argument === "--root" ? "root" : "codeowners"] = resolve(value);
      index += 1;
    } else if (argument === "--help" || argument === "-h") {
      usage();
    } else {
      usage(`unknown argument: ${argument}`);
    }
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const root = options.root;
  const codeownersPath = options.codeowners ?? resolve(root, ".github/CODEOWNERS");

  let text;
  try {
    text = readFileSync(codeownersPath, "utf8");
  } catch (error) {
    console.error(`error: could not read CODEOWNERS: ${error.message}`);
    process.exit(2);
  }

  const tracked = readTrackedPaths(root);
  if (!tracked.ok) {
    console.error(`error: could not list tracked paths: ${tracked.error}`);
    process.exit(2);
  }

  const entries = parseCodeowners(text);
  const unmatched = findUnmatchedPatterns(entries, tracked.paths);
  const report = {
    checkedPatterns: entries.length,
    trackedPaths: tracked.paths.length,
    unmatched,
  };

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
  }
  process.exitCode = unmatched.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
