#!/usr/bin/env node

import { readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const SOURCE_GLOBS = ["*.ts", "*.tsx", "*.js", "*.mjs", "*.py"];
const PYTHON_CHECK = [
  "import ast, json, sys",
  "errors = []",
  "for filename in json.load(sys.stdin):",
  "    try:",
  '        with open(filename, "r", encoding="utf-8") as source_file:',
  "            ast.parse(source_file.read(), filename=filename)",
  "    except SyntaxError as error:",
  '        errors.append({"file": filename, "line": error.lineno or 1, "column": error.offset or 1, "message": error.msg})',
  "    except (OSError, UnicodeError, ValueError) as error:",
  '        errors.append({"file": filename, "line": 1, "column": 1, "message": str(error)})',
  "print(json.dumps(errors))",
].join("\n");

export function loadTypeScript(root = process.cwd()) {
  const require = createRequire(path.join(root, "web", "package.json"));
  try { return require("typescript"); } catch { return null; }
}

function collectTrackedFiles(root, gitCommand = "git") {
  const result = spawnSync(gitCommand, ["ls-files", "-z", "--", ...SOURCE_GLOBS], {
    cwd: root, encoding: "utf8", maxBuffer: 10 * 1024 * 1024, windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    return { files: [], error: "Could not enumerate Git-tracked source files. Run this command from a Git checkout." };
  }
  return { files: result.stdout.split("\0").filter(Boolean).sort(), error: null };
}

function parseJavaScript(files, root, ts) {
  const errors = [];
  for (const filename of files) {
    const extension = path.extname(filename).toLowerCase();
    const scriptKind = extension === ".tsx" ? ts.ScriptKind.TSX : extension === ".ts" ? ts.ScriptKind.TS : ts.ScriptKind.JS;
    let source;
    try { source = readFileSync(path.join(root, filename), "utf8"); }
    catch (error) { errors.push({ file: filename, line: 1, column: 1, message: error.message }); continue; }
    const sourceFile = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, scriptKind);
    for (const diagnostic of sourceFile.parseDiagnostics ?? []) {
      const position = sourceFile.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
      errors.push({
        file: filename, line: position.line + 1, column: position.character + 1,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
      });
    }
  }
  return errors;
}

function parsePython(files, root, pythonCommands) {
  const candidates = pythonCommands ?? [["python3", ["-c", PYTHON_CHECK]], ["python", ["-c", PYTHON_CHECK]]];
  let lastFailure = null;
  for (const [command, args] of candidates) {
    const result = spawnSync(command, args, {
      cwd: root, encoding: "utf8", input: JSON.stringify(files),
      maxBuffer: 10 * 1024 * 1024, windowsHide: true,
    });
    if (result.error) { lastFailure = result.error; continue; }
    if (result.status !== 0) { lastFailure = new Error(result.stderr?.trim() || "Python syntax parser failed."); continue; }
    try { return JSON.parse(result.stdout); }
    catch { return { infrastructureError: "Python syntax parser returned invalid output." }; }
  }
  return { infrastructureError: lastFailure ? "Python 3 is required to parse tracked Python files." : "Python syntax parser could not be started." };
}

export function checkTrackedSyntax({ root = process.cwd(), typescript = loadTypeScript(root), gitCommand = "git", pythonCommands } = {}) {
  const tracked = collectTrackedFiles(root, gitCommand);
  if (tracked.error) return { exitCode: 2, filesChecked: 0, errors: [], infrastructureError: tracked.error };
  const files = tracked.files;
  const jsFiles = files.filter((filename) => /\.(?:ts|tsx|js|mjs)$/i.test(filename));
  const pyFiles = files.filter((filename) => /\.py$/i.test(filename));
  if (jsFiles.length > 0 && !typescript) {
    return { exitCode: 2, filesChecked: 0, errors: [], infrastructureError: "TypeScript is unavailable. Run pnpm install from the repository root." };
  }
  const errors = typescript ? parseJavaScript(jsFiles, root, typescript) : [];
  const pythonResult = pyFiles.length > 0 ? parsePython(pyFiles, root, pythonCommands) : [];
  if (!Array.isArray(pythonResult)) {
    return { exitCode: 2, filesChecked: jsFiles.length, errors, infrastructureError: pythonResult.infrastructureError };
  }
  errors.push(...pythonResult);
  errors.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line || left.column - right.column);
  return { exitCode: errors.length > 0 ? 1 : 0, filesChecked: files.length, errors };
}

function main(args = process.argv.slice(2)) {
  const report = checkTrackedSyntax();
  if (args.includes("--json")) console.log(JSON.stringify(report, null, 2));
  else if (report.infrastructureError) console.error(report.infrastructureError);
  else if (report.errors.length === 0) console.log("Tracked-source syntax check passed (" + report.filesChecked + " files).");
  else {
    for (const error of report.errors) console.error(error.file + ":" + error.line + ":" + error.column + ": " + error.message);
    console.error("Found " + report.errors.length + " syntax error(s) in tracked source.");
  }
  process.exitCode = report.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
