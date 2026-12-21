import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  codeownersFinding,
  findUnmatchedPatterns,
  formatReport,
  matchesPattern,
  parseCodeowners,
} from "./check-codeowners-patterns.mjs";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "check-codeowners-patterns.mjs");

function runCli(...args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return {
    status: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
  };
}

function makeRepo(t, files, codeowners) {
  const root = mkdtempSync(join(tmpdir(), "talos-codeowners-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const init = spawnSync("git", ["init", "-q", root], { encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);

  for (const file of files) {
    const absolute = join(root, file);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, "tracked\n");
  }
  mkdirSync(join(root, ".github"), { recursive: true });
  writeFileSync(join(root, ".github/CODEOWNERS"), codeowners);

  const add = spawnSync("git", ["-C", root, "add", "--all"], { encoding: "utf8" });
  assert.equal(add.status, 0, add.stderr);
  return root;
}

test("parses owners while ignoring comments and blank lines", () => {
  const entries = parseCodeowners([
    "# routing rules",
    "",
    "contracts/**   @enliven17 @audit",
    "docs/*.md @docs",
  ].join("\n"));

  assert.deepEqual(entries, [
    { line: 3, pattern: "contracts/**", owners: ["@enliven17", "@audit"] },
    { line: 4, pattern: "docs/*.md", owners: ["@docs"] },
  ]);
});

test("matches anchored, unanchored, wildcard and directory patterns", () => {
  assert.equal(matchesPattern("contracts/**", "contracts/lending/lib.rs"), true);
  assert.equal(matchesPattern("contracts/**", "web/contracts/lending/lib.rs"), false);
  assert.equal(matchesPattern("*.md", "docs/README.md"), true);
  assert.equal(matchesPattern("web/src/lib/stellar*", "web/src/lib/stellar-sdk.ts"), true);
  assert.equal(matchesPattern("web/src/lib/stellar*", "web/src/lib/stellar/x.ts"), false);
  assert.equal(matchesPattern("docs/ARCHIVE/", "docs/ARCHIVE/2026/a.md"), true);
  assert.equal(matchesPattern("src/App?.ts", "src/App1.ts"), true);
  assert.equal(matchesPattern("src/[AB].ts", "src/A.ts"), true);
});

test("reports patterns that no longer match after a file move", () => {
  const entries = parseCodeowners([
    "contracts/** @enliven17",
    "web/src/lib/stellar* @enliven17",
    "packages/old/payments/** @payments",
  ].join("\n"));

  const unmatched = findUnmatchedPatterns(entries, [
    "contracts/lending/lib.rs",
    "web/src/lib/stellar-sdk.ts",
    "packages/new/payments/router.ts",
  ]);

  assert.deepEqual(unmatched, [
    { line: 3, pattern: "packages/old/payments/**", owners: ["@payments"] },
  ]);
  assert.match(formatReport({ checkedPatterns: 3, trackedPaths: 3, unmatched }), /line 3: packages\/old\/payments\/\*\*/);
});

test("directory patterns still match nested files (boundary case)", () => {
  const entries = parseCodeowners("packages/prime-agent/src/talos_agent/payments/** @enliven17");
  assert.deepEqual(
    findUnmatchedPatterns(entries, [
      "packages/prime-agent/src/talos_agent/payments/settlement.rs",
      "packages/prime-agent/src/talos_agent/payments/nested/receipt.rs",
    ]),
    [],
  );
});

test("doctor finding is structured and sanitized", () => {
  const finding = codeownersFinding({
    root: "/checkout",
    readFile: () => "contracts/** @enliven17\nlegacy/old/** @legacy\n",
    run: () => "contracts/lending/lib.rs\0web/README.md\0",
  });

  assert.equal(finding.id, "codeowners");
  assert.equal(finding.ok, false);
  assert.equal(finding.code, "unmatched_patterns");
  assert.match(finding.observed, /legacy\/old\/\*\*/);
  assert.doesNotMatch(finding.message, /\/checkout/);
});

test("CLI exits 0 when every pattern matches and 1 when one is stale", (t) => {
  const root = makeRepo(
    t,
    ["contracts/lending/lib.rs", "web/src/lib/stellar-sdk.ts"],
    "contracts/** @enliven17\nweb/src/lib/stellar* @enliven17\n",
  );

  const ok = runCli("--root", root);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /All 2 CODEOWNERS patterns match/);

  writeFileSync(join(root, ".github/CODEOWNERS"), "contracts/** @enliven17\nlegacy/gone/** @legacy\n");
  const stale = runCli("--root", root, "--json");
  assert.equal(stale.status, 1);
  const report = JSON.parse(stale.stdout);
  assert.equal(report.unmatched.length, 1);
  assert.equal(report.unmatched[0].pattern, "legacy/gone/**");
});
