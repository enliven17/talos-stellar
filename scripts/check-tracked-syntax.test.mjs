import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test, { afterEach } from "node:test";
import { checkTrackedSyntax, loadTypeScript } from "./check-tracked-syntax.mjs";

const repositoryRoot = path.resolve(new URL("..", import.meta.url).pathname);
const temporaryRoots = [];

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "talos-syntax-"));
  temporaryRoots.push(root);
  spawnSync("git", ["init", "-q"], { cwd: root });
  spawnSync("git", ["config", "user.email", "syntax-test@example.invalid"], { cwd: root });
  spawnSync("git", ["config", "user.name", "Syntax Test"], { cwd: root });
  return root;
}
function write(root, filename, content) {
  const target = path.join(root, filename);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}
function track(root, files) {
  const result = spawnSync("git", ["add", "--", ...files], { cwd: root });
  assert.equal(result.status, 0, result.stderr?.toString());
}
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("accepts valid tracked TS, TSX, JS, MJS and Python files and ignores untracked files", () => {
  const root = fixture();
  write(root, "src/valid.ts", "export const count: number = 1;\n");
  write(root, "src/component.tsx", "export const View = () => <div />;\n");
  write(root, "src/valid.js", "export const enabled = true;\n");
  write(root, "src/valid.mjs", "export default function ready() { return true; }\n");
  write(root, "agent/valid.py", "def ready():\n    return True\n");
  write(root, "untracked.py", "def broken(:\n");
  track(root, ["src/valid.ts", "src/component.tsx", "src/valid.js", "src/valid.mjs", "agent/valid.py"]);
  const report = checkTrackedSyntax({ root, typescript: loadTypeScript(repositoryRoot) });
  assert.equal(report.exitCode, 0);
  assert.equal(report.filesChecked, 5);
  assert.deepEqual(report.errors, []);
});

test("reports parser failures with tracked file names and one-based source locations", () => {
  const root = fixture();
  write(root, "src/bad.ts", "export const value: = 1;\n");
  write(root, "src/bad.tsx", "export const View = <div>;\n");
  write(root, "src/bad.js", "const = 1;\n");
  write(root, "src/bad.mjs", "export default ;\n");
  write(root, "agent/bad.py", "def broken(:\n    pass\n");
  track(root, ["src/bad.ts", "src/bad.tsx", "src/bad.js", "src/bad.mjs", "agent/bad.py"]);
  const report = checkTrackedSyntax({ root, typescript: loadTypeScript(repositoryRoot) });
  assert.equal(report.exitCode, 1);
  assert.deepEqual([...new Set(report.errors.map((error) => error.file))], ["agent/bad.py", "src/bad.js", "src/bad.mjs", "src/bad.ts", "src/bad.tsx"]);
  assert.ok(report.errors.every((error) => error.line >= 1 && error.column >= 1));
  assert.deepEqual(report.errors.map((error) => error.file), ["agent/bad.py", "src/bad.js", "src/bad.mjs", "src/bad.ts", "src/bad.tsx"]);
});

test("returns a stable infrastructure exit code when the TypeScript parser is unavailable", () => {
  const root = fixture();
  write(root, "src/file.ts", "export const value = 1;\n");
  track(root, ["src/file.ts"]);
  const report = checkTrackedSyntax({ root, typescript: null });
  assert.equal(report.exitCode, 2);
  assert.match(report.infrastructureError, /TypeScript is unavailable/);
});
