#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { codeownersFinding } from "./check-codeowners-patterns.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const MINIMUMS = {
  node: [20, 0, 0],
  pnpm: [9, 0, 0],
  python: [3, 11, 0],
};

const INSTALL_HINTS = {
  node: "Install Node.js 20 or newer from https://nodejs.org/.",
  pnpm: "Enable Corepack, then run `corepack prepare pnpm@9 --activate`.",
  python: "Install Python 3.11 or newer from https://www.python.org/downloads/.",
  uv: "Install uv using the instructions at https://docs.astral.sh/uv/getting-started/installation/.",
  rustc: "Install the stable Rust toolchain with rustup: https://rustup.rs/.",
  cargo: "Install the stable Rust toolchain with rustup: https://rustup.rs/.",
  rustTarget: "Run `rustup target add wasm32v1-none`.",
  docker: "Install Docker Desktop or Docker Engine: https://docs.docker.com/get-docker/.",
  stellar: "Optional: install the Stellar CLI with `cargo install --locked stellar-cli --features opt`.",
};

export const FAILURE_REASONS = Object.freeze({
  MISSING: "missing",
  UNSUPPORTED: "unsupported",
  EXECUTION_FAILURE: "execution-failure",
});

function sentence(...parts) {
  return parts.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

function detailSentence(message) {
  return /[.!?]$/.test(message) ? message : `${message}.`;
}

function isMissingError(error) {
  if (error?.code === "ENOENT") return true;
  return /not found|not recognized as an internal or external command|\bENOENT\b/i.test(String(error?.message ?? ""));
}

function describeExecutionFailure(error) {
  return String(error?.message ?? error ?? "").replace(/\s+/g, " ").trim() || "the executable could not be started";
}

export function runCommand(command, args, platform = process.platform) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    shell: platform === "win32",
    windowsHide: true,
  });

  if (result.error) throw result.error;
  if (result.status !== 0) {
    const error = new Error(result.stderr?.trim() || `${command} exited with status ${result.status}`);
    error.code = result.status === 127 || result.status === 9009 ? "ENOENT" : "COMMAND_FAILED";
    throw error;
  }
  return result.stdout.trim();
}

function parseVersion(output) {
  const match = String(output).match(/(?:^|\D)(\d+)\.(\d+)(?:\.(\d+))?/);
  return match ? match.slice(1).map((part) => Number(part ?? 0)) : null;
}

function compareVersions(actual, minimum) {
  for (let index = 0; index < minimum.length; index += 1) {
    const difference = (actual[index] ?? 0) - minimum[index];
    if (difference !== 0) return difference;
  }
  return 0;
}

export function probe(run, candidates) {
  let failure = null;
  for (const [command, args] of candidates) {
    try {
      const output = run(command, args);
      if (output) return { command, output };
      if (failure?.reason !== FAILURE_REASONS.EXECUTION_FAILURE) {
        failure = {
          command,
          reason: FAILURE_REASONS.EXECUTION_FAILURE,
          message: `${command} produced no output`,
        };
      }
    } catch (error) {
      const reason = isMissingError(error) ? FAILURE_REASONS.MISSING : FAILURE_REASONS.EXECUTION_FAILURE;
      if (reason === FAILURE_REASONS.EXECUTION_FAILURE || failure?.reason !== FAILURE_REASONS.EXECUTION_FAILURE) {
        failure = {
          command,
          reason,
          message: describeExecutionFailure(error),
        };
      }
    }
  }
  return failure;
}

function failureResult(name, probed, hint, { id, expected, missingMessage, optional = false } = {}) {
  const missing = probed?.reason !== FAILURE_REASONS.EXECUTION_FAILURE;
  return {
    id,
    name,
    ok: false,
    reason: missing ? FAILURE_REASONS.MISSING : FAILURE_REASONS.EXECUTION_FAILURE,
    severity: optional ? "warning" : "error",
    code: missing ? (optional ? "optional_tool_missing" : "tool_missing") : "execution_failure",
    expected,
    observed: null,
    message: missing
      ? missingMessage ?? `${name} not found. ${hint}`
      : sentence(`${name} could not be executed (${probed.command}).`, detailSentence(probed.message), hint),
    ...(optional ? { optional: true } : {}),
  };
}

function presenceResult(name, probed, { id, expected, describe, observe, hint, missingMessage, optional = false }) {
  if (!probed || probed.reason) {
    return failureResult(name, probed, hint, { id, expected, missingMessage, optional });
  }
  const observed = observe(probed);
  return {
    id,
    name,
    ok: true,
    severity: "info",
    code: observed === null ? "version_unrecognized" : "ok",
    expected,
    observed,
    message: describe(probed, observed),
    ...(optional ? { optional: true } : {}),
  };
}

function versionResult(name, output, minimum, hint, id) {
  const expected = `>=${minimum.join(".")}`;
  if (!output) {
    return failureResult(name, null, hint, { id, expected });
  }

  const version = parseVersion(output);
  if (!version) {
    // Raw tool output is not echoed: it can contain local paths.
    return {
      id,
      name,
      ok: false,
      reason: FAILURE_REASONS.UNSUPPORTED,
      severity: "error",
      code: "version_unrecognized",
      expected,
      observed: null,
      message: `Could not read the ${name} version; expected ${expected}. ${hint}`,
    };
  }

  const versionText = version.join(".");
  if (compareVersions(version, minimum) < 0) {
    const minimumText = minimum.join(".");
    return {
      id,
      name,
      ok: false,
      reason: FAILURE_REASONS.UNSUPPORTED,
      severity: "error",
      code: "version_mismatch",
      expected,
      observed: versionText,
      message: `${name} ${versionText} is too old; ${minimumText} or newer is required. ${hint}`,
    };
  }
  return { id, name, ok: true, severity: "info", code: "ok", expected, observed: versionText, message: `${name} ${versionText}` };
}

function probedVersionResult(name, probed, minimum, hint, id) {
  if (!probed || probed.reason) return failureResult(name, probed, hint, { id, expected: `>=${minimum.join(".")}` });
  return versionResult(name, probed.output, minimum, hint, id);
}

function runTrackedSyntaxCheck() {
  const checker = fileURLToPath(new URL("./check-tracked-syntax.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [checker, "--json"], {
    cwd: process.cwd(),
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error || result.status === 2) {
    return { exitCode: 2, filesChecked: 0, errors: [{ file: "<syntax-checker>", line: 1, column: 1, message: "The tracked-source syntax checker could not run." }] };
  }
  try { return JSON.parse(result.stdout); }
  catch { return { exitCode: 2, filesChecked: 0, errors: [{ file: "<syntax-checker>", line: 1, column: 1, message: "The tracked-source syntax checker returned invalid output." }] }; }
}

export function diagnose({ run = runCommand, platform = process.platform, nodeVersion = process.version, syntaxCheck } = {}) {
  const results = [];
  results.push(versionResult("Node.js", nodeVersion, MINIMUMS.node, INSTALL_HINTS.node, "node"));

  const windows = platform === "win32";
  const pnpm = probe(run, windows
    ? [["pnpm", ["--version"]], ["pnpm.cmd", ["--version"]]]
    : [["pnpm", ["--version"]]]);
  results.push(probedVersionResult("pnpm", pnpm, MINIMUMS.pnpm, INSTALL_HINTS.pnpm, "pnpm"));

  const pythonCandidates = windows
    ? [["py", ["-3", "--version"]], ["python", ["--version"]], ["python3", ["--version"]]]
    : [["python3", ["--version"]], ["python", ["--version"]]];
  const python = probe(run, pythonCandidates);
  results.push(probedVersionResult("Python", python, MINIMUMS.python, INSTALL_HINTS.python, "python"));

  const uv = probe(run, windows
    ? [["uv", ["--version"]], ["uv.exe", ["--version"]]]
    : [["uv", ["--version"]]]);
  results.push(presenceResult("uv", uv, {
    id: "uv",
    expected: "installed (any version)",
    observe: (probed) => parseVersion(probed.output)?.join(".") ?? null,
    describe: (_probed, observed) => (observed ? `uv ${observed}` : "uv installed (version unavailable)"),
    hint: INSTALL_HINTS.uv,
    missingMessage: `uv not found. ${INSTALL_HINTS.uv}`,
  }));

  const rustc = probe(run, [["rustc", ["--version"]]]);
  results.push(probedVersionResult("Rust compiler", rustc, [1, 0, 0], INSTALL_HINTS.rustc, "rustc"));
  const cargo = probe(run, [["cargo", ["--version"]]]);
  results.push(probedVersionResult("Cargo", cargo, [1, 0, 0], INSTALL_HINTS.cargo, "cargo"));

  const target = rustc && !rustc.reason && probe(run, [["rustup", ["target", "list", "--installed"]]]);
  const targetMissing = `wasm32v1-none is not installed. ${INSTALL_HINTS.rustTarget}`;
  if (target?.reason === FAILURE_REASONS.EXECUTION_FAILURE) {
    results.push(failureResult("Rust Wasm target", target, INSTALL_HINTS.rustTarget, {
      id: "rust_wasm_target",
      expected: "wasm32v1-none",
      missingMessage: targetMissing,
    }));
  } else {
    const targetInstalled = target?.output?.split(/\s+/).includes("wasm32v1-none") ?? false;
    results.push({
      id: "rust_wasm_target",
      name: "Rust Wasm target",
      ok: targetInstalled,
      ...(targetInstalled ? {} : { reason: FAILURE_REASONS.MISSING }),
      severity: targetInstalled ? "info" : "error",
      code: targetInstalled ? "ok" : "target_missing",
      expected: "wasm32v1-none",
      observed: targetInstalled ? "installed" : "not installed",
      message: targetInstalled ? "wasm32v1-none installed" : targetMissing,
    });
  }

  const docker = probe(run, windows
    ? [["docker", ["--version"]], ["docker.exe", ["--version"]]]
    : [["docker", ["--version"]]]);
  results.push(probedVersionResult("Docker", docker, [1, 0, 0], INSTALL_HINTS.docker, "docker"));

  const stellar = probe(run, windows
    ? [["stellar", ["--version"]], ["stellar.exe", ["--version"]]]
    : [["stellar", ["--version"]]]);
  results.push(presenceResult("Stellar CLI", stellar, {
    id: "stellar",
    expected: "optional",
    observe: (probed) => parseVersion(probed.output)?.join(".") ?? null,
    describe: (_probed, observed) => (observed ? `stellar ${observed}` : "installed (version unavailable; optional)"),
    hint: INSTALL_HINTS.stellar,
    missingMessage: `not installed (optional). ${INSTALL_HINTS.stellar}`,
    optional: true,
  }));

  const syntaxReport = syntaxCheck ? syntaxCheck() : run === runCommand
    ? runTrackedSyntaxCheck()
    : { exitCode: 0, filesChecked: 0, errors: [] };
  const syntaxErrors = Array.isArray(syntaxReport.errors) ? syntaxReport.errors : [];
  const syntaxOk = syntaxReport.exitCode === 0;
  const syntaxLocations = syntaxErrors.slice(0, 5).map((error) =>
    error.file + ":" + (error.line ?? 1) + ":" + (error.column ?? 1),
  ).join(", ");
  results.push({
    id: "tracked_syntax",
    name: "Tracked source syntax",
    ok: syntaxOk,
    severity: syntaxOk ? "info" : "error",
    code: syntaxOk ? "ok" : syntaxReport.exitCode === 2 ? "checker_error" : "syntax_errors",
    expected: "all tracked TS/TSX/JS/MJS/Python files parse",
    observed: (syntaxReport.filesChecked ?? 0) + " files checked; " + syntaxErrors.length + " errors",
    message: syntaxOk
      ? "tracked source syntax (" + (syntaxReport.filesChecked ?? 0) + " files)"
      : syntaxReport.exitCode === 2 ? "Tracked-source syntax checker could not complete."
        : "Syntax errors in tracked source: " + (syntaxLocations || "see syntax:check output"),
  });

  const failedRequired = results.some((result) => !result.ok && !result.optional);
  return { results, exitCode: failedRequired ? 1 : 0 };
}

export function formatReport({ results }) {
  const lines = ["Talos local toolchain doctor"];
  for (const result of results) {
    const marker = result.ok ? "✓" : result.optional ? "!" : "✗";
    lines.push(`${marker} ${result.message}`);
  }
  return lines.join("\n");
}

export function formatJsonReport({ results, exitCode }) {
  return JSON.stringify({ exitCode, findings: results }, null, 2);
}

function main(args = process.argv.slice(2)) {
  const base = diagnose();
  const report = {
    ...base,
    results: [...base.results, codeownersFinding({ root: REPO_ROOT })],
  };
  report.exitCode = report.results.some((result) => !result.ok && !result.optional) ? 1 : 0;
  console.log(args.includes("--json") ? formatJsonReport(report) : formatReport(report));
  process.exitCode = report.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
