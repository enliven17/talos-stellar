# Contributing to Talos Protocol

Thanks for helping improve Talos Protocol. This guide covers the local development setup for the Node.js, Python, and Rust parts of the monorepo, the required environment files, and the workflow we expect for pull requests.

If you are looking for a good place to start, browse the open Wave issues:
https://github.com/enliven17/talos-stellar/issues?q=is%3Aissue+is%3Aopen+label%3A%22Stellar+Wave%22

## Prerequisites

Install these before you start working locally:

- Node.js 20 or newer
- pnpm 9 or newer
- Python 3.11 or newer
- `uv`
- Rust stable toolchain and `cargo`
- `pre-commit` (or install via `uv tool install pre-commit` / `pip install pre-commit`)
- Docker (for `scripts/local-stack.sh`)
- Optional: Soroban CLI, installed as `stellar` via `cargo install --locked stellar-cli --features opt`
- [`gitleaks`](https://github.com/gitleaks/gitleaks) secret scanner — `brew install gitleaks`, or download a binary from the [releases page](https://github.com/gitleaks/gitleaks/releases) (required for `pnpm run secrets:check`)

Before starting, run `pnpm doctor` to check the required local tool versions
and the Rust Wasm target. The optional Stellar CLI is reported as a warning;
missing or outdated required tools make the command exit with a non-zero code.
Use `pnpm doctor:json` for machine-readable findings, including each tool's
expected range and observed version. The JSON report preserves the doctor's
stable exit codes. Run its mocked platform-independent checks with
`pnpm doctor:test`. The doctor also reports a `codeowners` finding: every
pattern in [`.github/CODEOWNERS`](.github/CODEOWNERS) must still match at least
one tracked file so moved paths do not silently lose their reviewers.

To run that check on its own, use `pnpm codeowners:check` (or
`pnpm codeowners:check:json` for CI). It reads the local tracked tree with
`git ls-files`; it never contacts GitHub. Stale patterns are reported with
their CODEOWNERS line number. Focused fixtures live in
`scripts/check-codeowners-patterns.test.mjs` and run with
`pnpm test:codeowners`.

For an offline-reviewable release evidence bundle, run
`pnpm release:evidence -- --baseline <full-commit-sha>` with required check
IDs, check results, and sanitized artifact paths. Missing required checks are
recorded as `not-run`; the generator embeds artifact bytes and SHA-256 digests,
and refuses environment files, secret-bearing content, and paths outside the
repository. See [Release evidence bundle](docs/release-evidence.md) for the
complete options and privacy limits. Run its focused tests with
`pnpm release:evidence:test`.

The supported Node.js, pnpm, Python, Rust, and schema versions are recorded in
[`compatibility.json`](compatibility.json) and checked with
`pnpm run compat:check`. See [`docs/compatibility.md`](docs/compatibility.md)
when adding support for a new toolchain or schema version.

For the Rust contracts, also add the Wasm target:

```bash
rustup target add wasm32-unknown-unknown
```

## Cross-Package Task Runner

A `justfile` is provided for short, discoverable commands that run the same checks used by CI across all packages. Install `just`:

- **Linux/macOS**: `cargo install just`
- **Windows**: `winget install casey.just` or `scoop install just`

Run from the repository root:

```bash
just                    # List all available recipes
just test-web           # Run web package tests
just test-sdk           # Run SDK package tests
just test-agent         # Run prime-agent package tests
just test-contracts     # Run contracts package tests
just test-all           # Run all package tests
just lint-all           # Run lint for all packages
just stack-up           # Start local integration stack
just stack-down         # Stop local integration stack
just stack-logs         # View stack logs
just stack-reset        # Reset the stack
just stack-reset-data --yes    # Reset local test data
```

Each recipe runs the exact command used by the corresponding CI workflow, so local runs match CI behavior. The root `package.json` scripts remain unchanged; `just` is a convenience layer for contributors.

**Windows note**: The `just` tool runs on Windows, but some recipes (e.g., `stack-*`) use Bash scripts. On Windows, use WSL or Git Bash for those commands, or use the equivalent `pnpm` scripts from the root `package.json`.

## Repository Layout

- `web/` - Next.js application, API routes, and frontend
- `packages/prime-agent/` - Python agent runtime
- `contracts/` - Soroban smart contracts and deploy scripts (see `contracts/EVENTS.md` for the event schema)
- `packages/openclaw/` - skill definitions and agent helper code

## Setup

### 1. Clone the repo

```bash
git clone https://github.com/enliven17/talos-stellar.git
cd talos-stellar
```

### 2. Install Node.js dependencies

Install the workspace dependencies from the repository root:

```bash
pnpm install
```
Generate the dependency license report from the installed workspace graph:

```bash
pnpm licenses:report
```

The command writes `dist/licenses/dependency-licenses.json` and
`dist/licenses/dependency-licenses.md`. It fails closed when pnpm cannot read
the dependency graph or any dependency has missing or ambiguous license
metadata. The generated directory is a CI artifact and should not be committed.

If you only need the web app, you can still work from the root with `pnpm dev` because the root package forwards to `web/`.

### 3. Set up Python with `uv`

Install the agent dependencies and the dev extras:

```bash
cd packages/prime-agent
uv sync --extra dev
```

Run the agent with:

```bash
uv run talos-agent start
```

### 4. Set up Rust and Soroban

From `contracts/`:

```bash
cargo test
cargo build --target wasm32-unknown-unknown --release
```

To deploy the contracts to testnet, use the provided script from a Bash-compatible shell:

```bash
./deploy.sh testnet
```

The script prints the deployed contract IDs that need to be copied into the web app environment file.

### 5. Install pre-commit hooks

To automatically catch formatting, lint, and secret leaks before committing:

```bash
pre-commit install
```

To run all configured hooks manually against changed files or all files:

```bash
pre-commit run
pre-commit run --all-files
```

## Environment Files

The repo already includes verified example files for each runtime. Copy them before running locally:

- `web/.env.example` -> `web/.env.local`
- `packages/prime-agent/.env.example` -> `packages/prime-agent/.env`
- `contracts/.env.example` -> `contracts/.env`

### Web app env

`web/.env.example` contains the web app, database, Stellar, x402, and AI service variables. The most important entries are:

- `DATABASE_URL` and `DIRECT_URL`
- `STELLAR_NETWORK`, `STELLAR_HORIZON_URL`, and `STELLAR_RPC_URL`
- `STELLAR_OPERATOR_SECRET_KEY` and `STELLAR_OPERATOR_PUBLIC_KEY`
- `NEXT_PUBLIC_STELLAR_OPERATOR_PUBLIC_KEY`
- `NEXT_PUBLIC_TALOS_REGISTRY_CONTRACT` and `NEXT_PUBLIC_TALOS_NAME_SERVICE_CONTRACT`
- `X402_FACILITATOR_URL`, `X402_API_KEY`, and `X402_SETTLEMENT_NETWORK`
- `GROQ_API_KEY` or `OPENAI_API_KEY`
- `TAVILY_API_KEY`

If you deploy new contracts, update the contract IDs in `web/.env.local` with the values printed by `contracts/deploy.sh`.

### Prime agent env

`packages/prime-agent/.env.example` configures the Talos agent runtime. It documents:

- `TALOS_API_KEY` or `TALOS_API_KEYS`
- `TALOS_ID` and `TALOS_API_URL`
- `GROQ_API_KEY` or `OPENAI_API_KEY`
- `X_USERNAME`, `X_PASSWORD`, and `X_EMAIL`
- `BROWSER_HEADLESS`
- agent timing and approval settings such as `AGENT_CYCLE_INTERVAL`, `POLLING_INTERVAL`, and `APPROVAL_THRESHOLD`
- opt-in durable job inbox/outbox settings under `TALOS_DURABLE_JOB_EFFECTS_*` and `TALOS_JOB_EFFECT_*`

### Contracts env

`contracts/.env.example` is for contract deployment and signer configuration. It includes:

- `STELLAR_SECRET_KEY`
- `TALOS_PROTOCOL_WALLET`
- commented placeholders for the post-deployment contract IDs used by the web app

## Running the Project

### One-command local integration stack

A reproducible local integration stack is available for contributors:

```bash
pnpm stack:up
```

This starts PostgreSQL, a mock Stellar provider, the web app, and seeds the local database. The web service exposes health and readiness endpoints at `/api/health` and `/api/health/ready`.

Use these commands to manage the environment:

```bash
pnpm stack:logs
pnpm stack:down
pnpm stack:reset
```

`pnpm stack:reset` destroys the stack volumes and re-imports everything. To clear
local test data without recreating the stack, use the safe reset instead:

```bash
pnpm stack:reset-data --dry-run    # preview the tables and row counts
pnpm stack:reset-data --yes        # truncate local test data
pnpm stack:reset-data --yes --seed # truncate, then re-run db:seed
```

It only ever targets a loopback database, requires `--yes` to destroy anything,
and never logs credentials. See
[docs/local-test-data-reset.md](./docs/local-test-data-reset.md) for the full
behavior contract. Regression tests for the shell layer: `bash scripts/local-stack.test.sh`.

For symptoms, root causes, and fixes for common local setup failures (port conflicts, stale volumes, migration journal mismatches, seed guard refusals, and missing environment variables), see the [Local Stack Troubleshooting Guide](./docs/TROUBLESHOOTING.md).

The stack defaults to the web service and a mock Stellar provider. Add the optional prime-agent service with:

```bash
docker compose --profile agent up -d prime-agent
```

#### Deterministic smoke fixture

The local stack's expected shape — ports, health endpoints, and mock marketplace
agents — is captured in a deterministic fixture at
`web/tests/fixtures/smoke-fixture.json`. Regenerating it is byte-stable (no
timestamps, randomness, or network): every run on any machine produces identical
output, so diffs in review are meaningful.

The exact local command to verify the fixture is canonical and drift-free:

```bash
pnpm smoke:fixture:check
```

To regenerate it after intentionally changing the fixture definition in
`scripts/smoke-fixture.lib.mjs`:

```bash
pnpm smoke:fixture:gen
```

Focused tests (positive, negative, boundary, regression, and privacy coverage):

```bash
pnpm --dir web exec vitest run tests/smoke-fixture.unit.test.ts
```

Behavior notes:

- **Fail closed** — ambiguous, malformed, or secret-shaped input aborts with a
  non-zero exit and an explicit, privacy-safe error. Field names that look like
  secrets (`secret`, `seed`, `private key`, `password`, `api key`, `proof`, …)
  are rejected outright and their values are never logged or returned.
- **Placeholder data only** — the fixture never contains real keys, seeds, or
  payment proofs; agent addresses are deterministic truncated placeholders in
  the same style as the demo seed.
- **CI** — `pnpm smoke:fixture:check` is safe to wire into any workflow step;
  it exits `0` when the committed fixture matches the canonical output and `1`
  with a regeneration hint otherwise.

### Web

From the repo root:

```bash
pnpm dev
```

Or from `web/`:

```bash
cd web
pnpm dev
```

Other useful web commands:

```bash
pnpm build
pnpm lint
pnpm test:unit
pnpm test:e2e
pnpm test:bench       # Run performance benchmarks
```

See [BENCHMARKS.md](./BENCHMARKS.md) for the benchmark system documentation.

Any PR that changes `web/drizzle/**` or `web/src/db/**` is validated by the `Web Migrations CI`
workflow, which applies your migrations to an ephemeral Postgres instance. See
[`MIGRATIONS.md`](./MIGRATIONS.md) for what it checks, how to reproduce it locally, and rollback
guidance.

### Prime Agent

```bash
cd packages/prime-agent
uv run talos-agent start
```

### Contracts

```bash
cd contracts
cargo test
cargo build --target wasm32-unknown-unknown --release
```

If you are iterating on contract behavior, also run the Wasm-target test path used by CI:

```bash
cargo test --target wasm32-unknown-unknown
```

## Focused Test Selection and CI Triage

Run the smallest test set that covers the files you touched before falling back to a full suite. The commands below avoid database resets and hidden local state. Run them after installing dependencies with `pnpm install` at the repository root, `uv sync --extra dev` in `packages/prime-agent/`, or the Rust setup from the prerequisites. In this section, commands that call package scripts use `pnpm run <script>` so the script name can be checked directly in the package's `package.json`.

If you change a documented `npm` or `pnpm` command, run
`pnpm run docs:scripts:check` to confirm it still matches the target
`package.json`. See
[`docs/documented-scripts.md`](docs/documented-scripts.md).

### Web changes

Use the web package scripts for Next.js, API, database, and DevX changes. The main test artifact is the Vitest report in stdout. Benchmark jobs also upload `.benchmarks/` as the `benchmark-artifacts` workflow artifact.

```bash
# POSIX shells
pnpm --dir web exec vitest run tests/health.test.ts
pnpm --dir web exec vitest run tests/*.unit.test.ts
pnpm --dir web exec vitest run tests/openapi-snapshot.test.ts
pnpm --dir web exec vitest run src/area/devx/__tests__/runner.test.ts
pnpm --dir web run lint
pnpm --dir web exec tsc --noEmit
```

```powershell
# Windows PowerShell
pnpm --dir web exec vitest run tests\health.test.ts
pnpm --dir web exec vitest run tests\*.unit.test.ts
pnpm --dir web exec vitest run tests/openapi-snapshot.test.ts
pnpm --dir web exec vitest run src/area/devx/__tests__/runner.test.ts
pnpm --dir web run lint
pnpm --dir web exec tsc --noEmit
```

Choose the focused command by area:

| Changed files | Focused command | CI workflow |
| --- | --- | --- |
| `web/src/app/api/**`, `web/src/lib/openapi.ts`, `web/tests/fixtures/openapi.snapshot.json` | `pnpm --dir web exec vitest run tests/openapi-snapshot.test.ts` | `Web OpenAPI CI` |
| `web/drizzle/**`, `web/src/db/**`, `web/drizzle.config.ts` | `pnpm --dir web run db:migrate`, then the specific DB test with `pnpm --dir web exec vitest run tests/<name>.test.ts` | `Web Migrations CI` |
| `web/src/area/devx/**` | `pnpm --dir web exec vitest run src/area/devx/__tests__/runner.test.ts` | `Benchmark CI - regression gates` |
| API route or library unit tests | `pnpm --dir web exec vitest run tests/<name>.test.ts` | `Deploy Web -> Vercel` |
| Local test-data reset (`web/src/lib/local-test-data-reset.ts`, `web/src/db/reset-test-data.ts`, `scripts/local-stack.sh`) | `pnpm --dir web exec vitest run tests/local-test-data-reset.unit.test.ts; bash scripts/local-stack.test.sh` | `Deploy Web -> Vercel` |
| Backup or restore paths | `pnpm --dir web exec vitest run tests/backup-restore-fixture.test.ts tests/backup-crypto.test.ts tests/backup-types.test.ts` | `Web Backups CI` |
| `web/src/lib/governance/consistency-report.ts` | `pnpm --dir web exec vitest run tests/lifecycle-consistency-report.unit.test.ts` | `Web & SDK CI` |
| `web/src/app/api/talos/[id]/retire/route.ts` | `pnpm --dir web exec vitest run tests/retire-lifecycle-history.unit.test.ts` | `Web & SDK CI` |

Use `pnpm --dir web run test:e2e` only when API route behavior depends on the running app or cross-route state. Use the local stack with `pnpm stack:up` when you need Postgres plus the mock Stellar provider, and clean it up with `pnpm stack:down`. Do not use `pnpm stack:reset` unless you intentionally want to destroy and recreate local stack data; `pnpm stack:reset-data` clears test rows without touching the stack volumes.

### Offline lifecycle consistency report

`web/src/lib/governance/consistency-report.ts` exports `buildConsistencyReport`, a pure, read-only function that compares lifecycle records, active service registrations, and unresolved commerce jobs. It surfaces contradictions without mutating any funded or operational state.

**Contract guarantees**
- The function never throws, never performs I/O, and never mutates its inputs.
- Each `Contradiction` carries a stable `code` from `CONTRADICTION_CODES`. Codes must not be repurposed once released — consumers branch on them.
- `consistent: true` means all three collections agree with the lifecycle state machine defined in `lifecycle.ts`.

**Contradiction codes**

| Code | Meaning |
|---|---|
| `TERMINAL_AGENT_ONLINE` | Agent is in a terminal state but `agentOnline` is `true`. |
| `TERMINAL_AGENT_WITH_ACTIVE_SERVICE` | Terminal agent has a service with a live Stellar payment key. |
| `TERMINAL_AGENT_WITH_UNRESOLVED_JOBS` | Terminal agent has commerce jobs that have not reached a terminal status. |
| `ACTIVE_AGENT_OFFLINE_FLAG` | Agent is `active` (should accept work) but `agentOnline` is `false`. |
| `STALE_RETIRED_TIMESTAMP` | Non-retired agent has a `retiredAt` timestamp set. |
| `RETIRED_STATE_MISSING_TIMESTAMP` | Agent is `retired` but has no `retiredAt` timestamp. |
| `TRANSIENT_AGENT_ONLINE` | Agent is in an in-flight state (`provisioning`, `retiring`) but `agentOnline` is `true`. |

**Usage in the retire route**

`POST /api/talos/:id/retire` appends a `consistencyReport` field to the success response. The report evaluates the agent's post-retirement snapshot — it is observational only and has no effect on the retirement outcome.

**Focused test command**

```bash
pnpm --dir web exec vitest run tests/lifecycle-consistency-report.unit.test.ts
```

All tests use synthetic in-memory fixtures. No database, network connection, or Stellar credentials are required. Each contradiction code has a BEFORE/AFTER case that shows the snapshot before and after the contradiction is resolved.



The TypeScript SDK lives in `packages/sdk/`. The expected build artifact is `packages/sdk/dist/`, including the browser bundle at `packages/sdk/dist/browser/sdk.bundle.js`.

```bash
# POSIX shells
pnpm --filter @talos-protocol/sdk exec vitest run tests/client.test.ts
pnpm --filter @talos-protocol/sdk run build
pnpm --filter @talos-protocol/sdk exec tsc --noEmit
```

```powershell
# Windows PowerShell
pnpm --filter @talos-protocol/sdk exec vitest run tests\client.test.ts
pnpm --filter @talos-protocol/sdk run build
pnpm --filter @talos-protocol/sdk exec tsc --noEmit
```

Choose the focused command by area:

| Changed files | Focused command | CI workflow |
| --- | --- | --- |
| `packages/sdk/src/**`, `packages/sdk/tests/**` | `pnpm --filter @talos-protocol/sdk exec vitest run tests/<name>.test.ts` | `SDK Compatibility Tests` |
| `packages/sdk/src/generated-types.ts`, `web/tests/fixtures/openapi.snapshot.json` | `pnpm --filter @talos-protocol/sdk run build`, then verify `git diff` | `SDK Types CI` |
| SDK build, packaging, or browser bundle files | `pnpm --filter @talos-protocol/sdk run build` | `SDK Compatibility Tests` |

If `SDK Compatibility Tests` reports a missing `compat:*` script, check `.github/workflows/sdk-compatibility.yml` and `packages/sdk/package.json` together. The workflow invokes smoke-test script names, while the package manifest is the source of available local scripts.

### Prime Agent changes

The Python agent uses `uv` from `packages/prime-agent/`. The expected artifacts are pytest and ruff output in the CI log.

```bash
# POSIX shells
cd packages/prime-agent
uv run pytest tests/test_scheduler.py -v
uv run pytest tests/ -v
uv run ruff check src tests
```

```powershell
# Windows PowerShell
Set-Location packages\prime-agent
uv run pytest tests\test_scheduler.py -v
uv run pytest tests\ -v
uv run ruff check src tests
Set-Location ..\..
```

Choose the focused command by area:

| Changed files | Focused command | CI workflow |
| --- | --- | --- |
| `packages/prime-agent/src/talos_agent/scheduler.py` | `uv run pytest tests/test_scheduler.py -v` | `Prime Agent CI` |
| `packages/prime-agent/src/talos_agent/backup_service.py`, `packages/prime-agent/tests/test_backup_service.py` | `uv run pytest tests/test_backup_service.py -v` | `Web Backups CI`, `Prime Agent CI` |
| Any other agent module | `uv run pytest tests/test_<area>.py -v`, plus `uv run ruff check src tests` | `Prime Agent CI` |

Some integration tests need external credentials or services such as Stellar, browser adapters, social adapters, or AI providers. If a failure is caused by a missing environment variable or refused network connection, document it as environment-dependent in your PR instead of replacing it with a broad unrelated suite.

### Contract changes

The Soroban contracts live in `contracts/`. The expected build artifacts are Wasm files under `contracts/target/wasm32-unknown-unknown/release/`.

```bash
# POSIX shells
cd contracts
cargo test -p talos-registry
cargo test
cargo build --target wasm32-unknown-unknown --release
pnpm --dir contracts exec tsc --noEmit
pnpm --dir contracts exec vitest run fixtures
```

```powershell
# Windows PowerShell
Set-Location contracts
cargo test -p talos-registry
cargo test
cargo build --target wasm32-unknown-unknown --release
pnpm --dir contracts exec tsc --noEmit
pnpm --dir contracts exec vitest run fixtures
Set-Location ..
```

Choose the focused command by area:

| Changed files | Focused command | CI workflow |
| --- | --- | --- |
| `contracts/talos_registry/**` | `cargo test -p talos-registry` | `Contracts CI` |
| `contracts/talos_name_service/**` | `cargo test -p talos-name-service` | `Contracts CI` |
| `contracts/talos_governance/**` | `cargo test -p talos-governance` | `Contracts CI` |
| `contracts/ttl_manager/**` | `cargo test -p ttl-manager` | `Contracts CI` |
| `contracts/storage_migration/**` | `cargo test -p storage-migration` | `Contracts CI` |
| `contracts/fixtures/**` | `pnpm --dir contracts exec tsc --noEmit; pnpm --dir contracts exec vitest run fixtures` | `Contracts CI` |
| Contract release output or Wasm compatibility | `cargo build --target wasm32-unknown-unknown --release` | `Contracts CI` |

Deploy commands such as `pnpm --dir contracts run deploy:testnet` and `./deploy.sh testnet` require configured Stellar credentials and network access. Treat failures from missing signers, RPC timeouts, Horizon rate limits, or Soroban testnet availability as deployment-environment issues unless local `cargo test` or Wasm build also fails.

### Runbook changes

Any `*RUNBOOK*.md` (for example [`docs/DR_RUNBOOK.md`](./docs/DR_RUNBOOK.md)) is validated for
required sections (triggers, verification, recovery, troubleshooting) and for referenced files and
commands actually existing. See [`OBSERVABILITY.md`](./OBSERVABILITY.md) for the monitoring signals
those runbooks respond to.

```bash
node scripts/validate-runbooks.mjs .
node --test scripts/validate-runbooks.test.mjs
```

| Changed files | Focused command | CI workflow |
| --- | --- | --- |
| `docs/*RUNBOOK*.md`, `*RUNBOOK*.md`, `OBSERVABILITY.md` | `node scripts/validate-runbooks.mjs .` | `Runbook Validation CI` |

The validator fails closed: a runbook missing a required section, a referenced file that no longer
exists, an unresolvable `pnpm --dir`/`pnpm --filter` script, or an unknown `uv run` binary are all
errors, and finding zero runbooks at all is treated as an error rather than silently passing.

### Common failure messages

| Message | Usually means | Next step |
| --- | --- | --- |
| `ERR_PNPM_OUTDATED_LOCKFILE` or frozen lockfile failures | `package.json` and lockfile are out of sync | Re-run the same install command locally and commit lockfile changes only when dependency changes are intentional. |
| `No test files found` | The path or glob does not match from the package working directory | Re-run from the package root or use `pnpm --dir <package> exec vitest run <path>`. |
| `DATABASE_URL` or `DIRECT_URL` is missing | The command needs a Postgres-backed environment | Copy `web/.env.example` to `web/.env.local` or use `pnpm stack:up` for local integration work. |
| `ECONNREFUSED`, `ENOTFOUND`, Horizon/RPC timeout, or preview URL missing | External service, local server, mock provider, or Vercel preview is unavailable | Check the named workflow logs first. If local unit tests pass and only the external service failed, note it as environment-dependent. |
| `schema.ts is out of sync with committed migration files` | Drizzle schema and migrations diverged | Run `pnpm --dir web run db:generate`, inspect the generated SQL, and commit it only when the schema change is intended. |
| `Generated types differ from committed version` | OpenAPI snapshot and SDK generated types drifted | Run the repository's generated-type workflow and review `packages/sdk/src/generated-types.ts`. |
| `Browser bundle not built` or missing `packages/sdk/dist/browser/sdk.bundle.js` | SDK build did not produce the expected browser artifact | Run `pnpm --filter @talos-protocol/sdk run build:browser` or the full SDK build. |
| `ruff` violations | Python formatting or lint rule failures | Run `uv run ruff check src tests` in `packages/prime-agent/` and fix the reported files. |
| `wasm32-unknown-unknown` target not installed | Rust cannot build Soroban Wasm artifacts | Run `rustup target add wasm32-unknown-unknown`. |
| `gitleaks is not installed` | The secret scanner is missing from PATH | Install gitleaks (see Prerequisites) and re-run `pnpm run secrets:check`. |
| `secret-scan: FAILED` with `file:line:rule` | A staged change contains a detected secret | Remove the secret and load it from the environment/secrets manager. Sanctioned false positives get a trailing `# gitleaks:allow` comment. |
| `unable to load gitleaks config` | `.gitleaks.toml` is missing or malformed | Restore/fix `.gitleaks.toml`; `pnpm run secrets:check` fails closed until the config is valid. |
| `Refusing to delete local test data without --yes` | The safe reset guards against accidental truncation | Re-run with `--yes`, or preview with `--dry-run`. |
| `Refusing to reset database "…" on non-local host "…"` (or `non-local host`) | `DATABASE_URL` points at a hosted database such as Supabase | Use `pnpm stack:reset-data` for the compose stack, or export a loopback `DATABASE_URL`. Remote hosts are refused by design — there is no override flag. |
| `local-stack: the postgres service is not running` | `pnpm stack:reset-data` was run before the stack came up | `pnpm stack:up`, then retry. The reset CLI is never invoked in this state. |
| `missing modelled tables` or `No Talos tables found` | The local database is not migrated | `pnpm --dir web run db:migrate`, then retry. |
| `Could not reach 127.0.0.1:5432` | The local database is unreachable after retries | Check `pnpm stack:logs`; start the stack with `pnpm stack:up`. |
| PR preview comment is present but Vercel URL is absent | The repo preview workflow provisions the mock DB; Vercel attaches previews separately | Check Vercel's GitHub integration/status before treating it as an application failure. |

## Code Style

- Keep changes small and focused
- Match the existing patterns in the area you are editing
- Prefer descriptive names over clever abstractions
- Add or update tests when behavior changes
- Do not commit secrets, keys, or generated `.env` files
- For TypeScript and React, run `pnpm lint` and the relevant `pnpm test:*` command before opening a PR
- For Python, prefer explicit types and validate changes with `uv run pytest`
- For provider job-effect changes, also run
  `uv run pytest tests/test_durable_job_effects.py` and follow the
  [durable job effects runbook](./docs/prime-agent-durable-job-effects.md).
- For Rust, keep formatting standard with `cargo fmt` and validate with `cargo test`

### Secret scanning

Local contribution checks include a [gitleaks](https://github.com/gitleaks/gitleaks) scan of your **staged changes**. The exact command to run before opening a PR is:

```bash
pnpm run secrets:check
```

(`pnpm run secrets:check` invokes `bash scripts/secret-scan.sh` — the single source of truth for local secret scanning.)

Behavior:

- **Nothing staged** — the check passes trivially (exit 0).
- **A secret is detected** — the check fails and prints only `file:line:rule` for each finding. Secret values and line contents are never echoed (output is redacted).
- **Missing or malformed `.gitleaks.toml`** — the check fails closed with an actionable error; it never reports “no secrets found” in that state.
- **`gitleaks` not installed or the scanner crashes** — the check fails closed with install/debug instructions (see Prerequisites). It never treats a scanner failure as a clean scan.
- **Boundary paths** — generated, vendored, build-output, and binary/asset paths are ignored via the explicit allowlist in [`.gitleaks.toml`](./.gitleaks.toml).
- **Sanctioned false positives** — add a trailing `# gitleaks:allow` comment on that line instead of widening the allowlist.

Regression tests for the check live in `scripts/secret-scan.test.sh` (`bash scripts/secret-scan.test.sh`).

## Database Transaction Retry & Serialization Hardening

For the cross-package, local-stack, release, security, and runtime metric
definitions used by operators, see [docs/operational-metrics.md](docs/operational-metrics.md).
Run `pnpm metrics:check` when changing a metric source or definition.

Critical database state transitions (money, token purchases, patron creation, job state transitions, agent genesis) use `withTransactionRetry` from `web/src/db/db-retry.ts` to automatically recover from PostgreSQL serialization conflicts (`40001`), deadlocks (`40P01`), lock timeouts (`55P03`), and transient connection failures.

### Environment Configuration

- `DB_TRANSACTION_RETRY_ENABLED`: Controls transaction retry behavior (default: `true`). Set to `false` to disable retries instantly.
- `DB_TRANSACTION_RETRY_MAX_RETRIES`: Maximum number of retry attempts (default: `5`).
- `DB_TRANSACTION_RETRY_INITIAL_DELAY_MS`: Initial exponential backoff delay in milliseconds (default: `50`).
- `DB_TRANSACTION_RETRY_MAX_DELAY_MS`: Maximum exponential backoff cap in milliseconds (default: `1000`).

### Operational Signals & Observability

Retries emit structured Pino log events with domain categories (`MONEY`, `TOKEN`, `PATRON`, `JOB`, `GENESIS`):

- `db_transaction_retry_attempt` (`logger.warn`): Logged when a retryable serialization/connection error triggers a retry attempt.
- `db_transaction_retry_success` (`logger.info`): Logged when a transaction succeeds after prior failed attempts.
- `db_transaction_retry_exhausted` (`logger.error`): Logged when maximum retry attempts are exceeded.

Sensitive data (keys, passphrases, raw payloads) are excluded from log context.

### Local Verification

To run unit and concurrency contention tests:

```bash
pnpm --filter web exec vitest run tests/db-retry.unit.test.ts tests/db-retry.contention.test.ts
```

### Rollback Guidance

If operational issues or database performance degradation occur:

1. Set `DB_TRANSACTION_RETRY_ENABLED=false` in `web/.env.local` or application environment variables.
2. Restart the web server. This immediately falls back to single-attempt database transactions without requiring application redeployments or code rollbacks.

## SDK Event Stream (`TalosEventStream`)

The `packages/sdk` package exports a browser and Node-compatible SSE client for the Talos platform event stream.

### Quick start

```ts
import { TalosEventStream, InMemorySeenStore } from "@talos-protocol/sdk";

const stream = new TalosEventStream("https://talos-stellar.vercel.app", {
  authHeader: "Bearer <api-key>",
  seenStore: new InMemorySeenStore(), // optional, suppresses duplicates on reconnect
});

stream.on("event", (evt) => console.log(evt.type, evt.data));
stream.on("error", (err, attempt) => console.error("attempt", attempt, err));
stream.on("close", () => console.log("stream closed"));

stream.connect();

// To stop:
stream.close();
```

### Configuration reference

| Option                 | Default       | Notes                                                     |
| ---------------------- | ------------- | --------------------------------------------------------- |
| `path`                 | `/api/events` | Stream endpoint path                                      |
| `authHeader`           | —             | Sent as `Authorization` header. Never logged.             |
| `maxReconnectAttempts` | `10`          | Total attempts before permanent close                     |
| `baseReconnectDelayMs` | `1000`        | Base delay; doubles per attempt; valid server `retry:` hints are capped at the maximum delay |
| `maxReconnectDelayMs`  | `30000`       | Backoff ceiling and server `retry:` hint cap          |
| `jitter`               | `true`        | Full-jitter on reconnect delay                            |
| `maxHeartbeatMisses`   | `3`           | Consecutive missed heartbeat ticks before stall reconnect |
| `heartbeatIntervalMs`  | `30000`       | Heartbeat watchdog interval                               |
| `seenStore`            | —             | `SeenStore` implementation for duplicate suppression      |
| `signal`               | —             | External `AbortSignal` to close the stream                |

Only `retry:` values containing ASCII digits are accepted; malformed retry
directives and unknown SSE fields are ignored.

### Operational signals

The optional `logger` receives structured, privacy-safe events (no payloads, no credentials):

| Event                      | Level | Meaning                                         |
| -------------------------- | ----- | ----------------------------------------------- |
| `sse:connecting`           | info  | Initial connect or reconnect                    |
| `sse:reconnect_scheduled`  | info  | Reconnect delay queued with `delayMs`           |
| `sse:duplicate_suppressed` | info  | An event ID was already in `seenStore`          |
| `sse:error`                | warn  | Connection error, `attempt` included            |
| `sse:heartbeat_miss`       | warn  | No server activity during watchdog interval     |
| `sse:stall_detected`       | warn  | `maxHeartbeatMisses` reached; forcing reconnect |
| `sse:budget_exhausted`     | warn  | All reconnect attempts used                     |
| `sse:handler_error`        | error | An `on("event")` handler threw                  |

Pass any `{ info, warn, error }` compatible logger (e.g. `pino`, `console`):

```ts
import pino from "pino";
const stream = new TalosEventStream(url, { logger: pino(), authHeader });
```

### Duplicate suppression

`InMemorySeenStore` (capacity 10 000, LRU eviction) covers process-lifetime dedup.
For cross-restart guarantees supply a persistent implementation:

```ts
class RedisSeenStore implements SeenStore {
  async has(id: string) {
    return Boolean(await redis.exists(`seen:${id}`));
  }
  async add(id: string) {
    await redis.set(`seen:${id}`, 1, "EX", 86400);
  }
}
```

### Rollback

`TalosEventStream` is additive — no existing API surface changed. To disable the feature: simply don't call `connect()`, or `close()` the stream immediately.

### Compatibility notes

- Requires `fetch` and `ReadableStream` (native in browsers and Node ≥ 18).
- In Node 18 you may need `--experimental-fetch` if not enabled by default; Node 20+ needs nothing.
- The `fetch` option in `TalosEventStreamOptions` lets you inject a polyfill or mock for older runtimes and tests.

### Local verification

```bash
cd packages/sdk
npm test        # runs vitest — all 93 tests should pass
npm run build   # tsc compile check
```

## PR Preview Environments

Talos Protocol supports reproducible, ephemeral per-PR web and database preview environments with automatic lifecycle management. This ensures contributors can verify full-stack changes safely before merging.

### Setup and Provisioning

When you open or synchronize a PR, the `PR Preview Provision` GitHub Action automatically provisions an ephemeral database branch (e.g., using Neon or a mock provider during development). It will:
1. Provision the database and configure environment naming (e.g., `pr-123`).
2. Run database migrations (`pnpm db:migrate`).
3. Seed the database with demo data (`pnpm db:seed-demo`).
4. Generate an isolated Vercel Preview URL linked to this ephemeral database.

A bot will comment on your PR with the connection details and the preview link once it is ready.

### Verification

To verify the preview environments locally or manually test the lifecycle:
```bash
# Provision a mock environment for a specific PR
pnpm --dir web env:provision 123 my-feature-branch

# Teardown the mock environment
pnpm --dir web env:teardown 123
```
Unit tests for the environment lifecycle logic reside in `web/src/area/devx/__tests__/environments.test.ts` (or similar tests). Make sure tests pass locally by running the relevant Vitest file directly, for example `pnpm --dir web exec vitest run src/area/devx/__tests__/environments.test.ts`.

### Rollback and Teardown

Preview environments are destroyed automatically when the PR is closed or merged via the `PR Preview Teardown` GitHub workflow.
Cost limits and TTLs (Time-To-Live) are enforced programmatically. If an environment becomes unstable, you can manually trigger a rebuild by closing and reopening the PR, or trigger the teardown script via CLI.

### Troubleshooting

For common local integration stack failures (Docker, port allocation, stale volumes, migration drift, seed guard refusals, or missing environment variables), see the [Local Stack Troubleshooting Guide](./docs/TROUBLESHOOTING.md).

For preview environments specifically:
- **Database provisioning fails**: Check the GitHub Actions logs for `PR Preview Provision`. Ensure your branch passes linting and type checks, as migration errors often cause provisioning failures.
- **Preview URL is missing**: Vercel manages the web preview natively. Ensure the Vercel GitHub integration is active for the repository.
- **Stale data**: The environment is seeded once upon provisioning. If you change the seed script, you may need to close and reopen the PR to provision a fresh database.

## CI Path Filtering (Changed-Path Package Matrix)

The unified CI workflow (`.github/workflows/ci.yml`) runs only the checks relevant to the packages affected by a PR. A detection script (`scripts/ci-detect-changes.sh`) diffs changed files against the PR base and builds a JSON matrix of affected packages.

### Path → package mapping

| Changed path pattern | Packages checked |
|---|---|
| `web/**` | web (typecheck, lint, unit tests) |
| `packages/sdk/**` | sdk (build/typecheck, tests) |
| `packages/prime-agent/**` | prime-agent (ruff, pytest) |
| `contracts/**` | contracts (cargo test, WASM build) |
| `pnpm-lock.yaml`, `package-lock.json`, `pnpm-workspace.yaml`, root `package.json`, `scripts/**`, `.github/**` | **ALL** packages |
| Unknown / unclassified files | **ALL** packages (fail-closed) |

### Local validation

To test the detection script locally before pushing:

```bash
# Dry-run against a specific commit range
BASE_SHA=<base> HEAD_SHA=<head> bash scripts/ci-detect-changes.sh

# Request the full matrix explicitly (no git access needed)
bash scripts/ci-detect-changes.sh --all

# Run the full test suite (this is the exact command CI runs as a
# self-test step in the `detect` job of `.github/workflows/ci.yml`)
bash scripts/ci-detect-changes.test.sh
```

### Failure semantics (fail closed, fail safe)

The detector never silently skips checks. Every degraded path produces the full package matrix and exits 0, so a broken detector cannot produce a falsely green run:

| Input | Behavior |
|---|---|
| Missing `BASE_SHA` / `HEAD_SHA` | `::error::` annotation, ALL packages, exit 0 |
| Malformed SHA / revision-like option injection | Rejected before git is called; `::error::` annotation, ALL packages, exit 0 |
| SHA does not resolve to a commit (e.g. force push, shallow clone) | `::error::` annotation, ALL packages, exit 0 |
| `git diff` failure | Retried up to `DETECT_MAX_DIFF_ATTEMPTS` (default 3) with `DETECT_DIFF_RETRY_BACKOFF_SECONDS` (default 1s) backoff; on exhaustion `::error::` annotation, ALL packages, exit 0 |
| Malformed retry env knobs | `::warning::` annotation, defaults used |
| Empty diff (base == head, no changed files) | Empty matrix `{"include":[]}` |
| Unclassified path | ALL packages; warning reports only the count of offending paths, never the paths themselves |
| `--all` flag or >2 positional args | Full matrix without git access; explicit error if more than 2 args |

Privacy-safety: diagnostics never echo raw input values (SHAs come from event payloads and paths may be attacker-controlled in fork PRs) and never include secrets, tokens, or payment proofs. The script only inspects file paths via `git diff --name-only -z` and never executes PR code.

### Design principles

- **Fail-closed**: if the detector cannot confidently determine the scope (invalid SHA, unrecognized path, git failure), ALL packages are checked — never zero.
- **Fail-safe**: every degraded path still exits 0 with a valid matrix, so a broken detector degrades to a full run instead of a silently skipped one.
- **No code execution from PRs**: the detector only inspects file paths via `git diff --name-only -z` (NUL-delimited, safe for spaces/unicode).
- **No secrets required**: works for fork PRs using only the GitHub-provided base/head SHAs.

### Existing per-package workflows

The following specialized workflows continue to run independently with their own path filters:

- `ci-prime-agent.yml` — prime-agent lint + tests
- `contracts-ci.yml` — contract tests + WASM build
- `sdk-compatibility.yml` — SDK build + tests across Node versions
- `sdk-types-ci.yml` — SDK generated-type drift detection
- `web-migrations-ci.yml` — web database migration validation
- `web-openapi-ci.yml` — web OpenAPI snapshot check
- `benchmark-ci.yml` — performance regression gates

The unified `ci.yml` workflow is an **additional** PR gate, not a replacement.

### Contract artifact caching

The workflows that build Soroban wasm artifacts (`contracts-ci.yml`, the contracts job in
`ci.yml`, `release-publish.yml`, and `sbom-provenance.yml`) cache
`contracts/target/wasm32-unknown-unknown/release` so dependency compilation is not repeated
on every run. The cache key combines the runner OS, a rustc fingerprint, and a strong
content hash of the contract build inputs (sources, manifests, `Cargo.lock`, cargo/soroban
config) computed by `scripts/ci-contract-cache.sh key-hash`. Restored entries are validated
before use (`validate`) and gated again after the build (`verify`); cold, corrupted, or
input-changed entries fall back to a full rebuild instead of failing the job or serving
stale bytes, while ambiguous key inputs and missing/invalid artifacts fail closed with an
explicit error. Only the build output directory is cached — never `.env` files, configs, or
secrets.

To validate the cache helpers locally before pushing:

```bash
bash scripts/ci-contract-cache.test.sh
```

## Pull Request Workflow

1. Create a branch from the latest `main`
2. Make your changes
3. Update documentation when setup steps or environment variables change
4. Run the relevant tests for the area you touched, plus `pnpm run secrets:check` (or `pre-commit run`) for the local contribution checks
5. Open a pull request using the template in [`.github/PULL_REQUEST_TEMPLATE.md`](./.github/PULL_REQUEST_TEMPLATE.md)
6. Link the issue in your PR description, for example `Closes #39`

**Note:** PR descriptions belong in the GitHub PR itself, not as markdown files in the repository. Do not add PR description files (e.g., `pr-*.md` or `pr-description.md`) to the repository root or elsewhere in the codebase.

## Releases

Versioning, changelogs, and tagging for `web`, `sdk`, `agent`, and `contracts` are automated —
see [`RELEASES.md`](./RELEASES.md). You don't need to do anything for this beyond writing
[Conventional Commits](https://www.conventionalcommits.org/) subjects (`feat: ...`, `fix: ...`,
etc.) in your PRs; version bumps are computed from those.

Every PR title is automatically checked by the
[`Release Checks`](.github/workflows/release-checks.yml) CI workflow. To
validate your PR title locally before pushing:

```bash
PR_TITLE="feat(sdk): add payments resource" \
  node scripts/release/check-release-note.mjs
```

The check fails (exit 1) when the title does not follow Conventional Commits
format. Rename the PR and re-push to fix it. See [`RELEASES.md`](./RELEASES.md)
for the full format reference and local reproduction steps.

## Issue and PR Templates

Use the templates already included in the repo when filing new work:

- Bug reports: [`.github/ISSUE_TEMPLATE/bug_report.md`](./.github/ISSUE_TEMPLATE/bug_report.md)
- Feature requests: [`.github/ISSUE_TEMPLATE/feature_request.md`](./.github/ISSUE_TEMPLATE/feature_request.md)
- Pull requests: [`.github/PULL_REQUEST_TEMPLATE.md`](./.github/PULL_REQUEST_TEMPLATE.md)

These templates are meant to capture the runtime, environment, and test details we need to review changes quickly.

### Contributor Metadata Testing

To run the tests for the contributor issue metadata parser, use:
```bash
node --test scripts/parse-issue-metadata.test.mjs
```

To test parsing a markdown file locally:
```bash
node scripts/parse-issue-metadata.mjs path/to/markdown.md
```
