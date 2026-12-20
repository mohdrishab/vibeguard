# VibeGuard

**Local-first JavaScript and TypeScript project scanner with deterministic checks and evidence-backed findings.**

VibeGuard currently provides project detection and a read-only scan using ESLint, the TypeScript compiler, a secret-pattern scanner, dependency audit, and heuristic React/Node performance checks. It does **not** currently diagnose or repair issues with AI.

Current workflow: **Inspect → Analyze → Prioritize → Report in the terminal or JSON**

> **Status: early prototype.** `init`, `scan`, and `config` are implemented. AI diagnosis, repair, verification, and report-file generation are not implemented yet — see [Roadmap](#roadmap).

## Install

Requires Node.js 22.13+. Install once, then scan any JavaScript/TypeScript project:

```bash
npm install -g @closed-door/cli
vibeguard scan .
vibeguard scan . --json
```

The published CLI is self-contained: the internal monorepo packages are bundled into its single entry point, so no other `@closed-door/*` packages are needed. Scans are read-only and work on projects with no ESLint or TypeScript config of their own.

To install from a local checkout instead of the registry:

```bash
pnpm install && pnpm build:standalone
cd packages/cli && npm pack --pack-destination ../..
npm i -g ./closed-door-cli-<version>.tgz
```

## Extra commands and flags

| Command                                                       | What it does                                                                                                                                       |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vibeguard scan . --fix-prompt`                               | Writes `vibeguard-fix-prompt.md`: one detailed prompt for an AI assistant covering every finding, with rules, redacted code and verification steps |
| `vibeguard scan . --prompts`                                  | Prints a short copy-paste prompt per finding                                                                                                       |
| `vibeguard scan . --report html\|markdown\|json [--out file]` | Writes a report with a 0-100 health score                                                                                                          |
| `vibeguard scan . --save-history`                             | Appends counts to `.vibeguard/history.json` and shows the score change                                                                             |
| `vibeguard scan . --explain`                                  | AI root-cause explanation of the top 5 findings (Gemini via `GEMINI_API_KEY`, else local Ollama)                                                   |
| `vibeguard fix .` / `fix . --apply`                           | Previews, then writes, ESLint's safe auto-fixes, verifies them and undoes them if verification fails                                               |
| `vibeguard verify . --baseline`, then `verify .`              | Records the state before a change, then rejects the change if it broke something or hid a problem                                                  |
| `vibeguard watch .`                                           | Re-scans on file changes                                                                                                                           |

`scan` never modifies source files, but the flags above write report, prompt and history files. `fix --apply` is the only command that edits source.

### Claude Code hook

`vibeguard hook install .` adds two hooks to the project's `.claude/settings.json`, so verification runs without being asked. A baseline is recorded when a session starts. When the agent finishes a turn that changed files, the changes are verified; if they are rejected, the agent is told why and gets one more try before the problem is shown to you. It needs `vibeguard` on your PATH. Edits you make yourself during a session are checked too.

### What verification rejects

- a finding that was not there before
- a `typecheck`, `build` or `test` script that passed before and fails now
- added `eslint-disable` or `@ts-ignore` comments, skipped tests, or removed test files
- changes to `tsconfig*.json`, `.vibeguardrc.json` or the `package.json` scripts

`fix --apply` and `verify` run your project's own scripts, so use `--no-scripts` on code you do not trust. Findings are matched by file and rule, so swapping one problem for another of the same rule in the same file is not detected. A reusable GitHub Action is in `.github/actions/vibeguard`.

### Expo demo script

```bash
vibeguard scan demo/broken-app --report html --fix-prompt --save-history
vibeguard fix demo/broken-app            # preview the diff
vibeguard fix demo/broken-app --apply
vibeguard scan demo/broken-app           # fewer findings, higher score
```

## Interactive console (in your terminal)

Run `vibeguard` with no arguments in a TTY, or `vibeguard repl`, to open the interactive scan console. Everything happens in the terminal — no browser, server or dashboard is involved.

```
vibeguard ❯ scan .
```

The console runs the real scanner and streams: a stage timeline, a progress bar tied to completed work, timestamped `[INFO] / [SCAN] / [WARN] / [PASS] / [DONE]` events, and findings as analyzers finish. When the scan ends, an interactive split-pane report opens:

- `↑` / `↓` (or `j` / `k`) select a finding; the right pane shows its evidence, explanation and recommended fix.
- `0`–`4` filter by severity, `c` cycles categories, `s` changes sort order, `/` searches titles and paths.
- `q` or `Esc` closes the report and returns to the prompt.
- `Ctrl+C` cancels a running scan (partial results are labeled as cancelled).
- `help`, `status`, `history`, `clear` and `exit` are also available at the prompt.

Piped input and non-TTY environments get plain deterministic output instead of the animated frame. Set `VIBEGUARD_REDUCED_MOTION=1` to disable in-place animation; `NO_COLOR` is honored by Chalk.

## Usage

All commands produce human output by default; add `--json` for stable, machine-readable output.

### `vibeguard init [dir] [--force] [--json]`

Detects the project stack, indexes files, and writes a starter `.vibeguardrc.json`. Existing configs are never overwritten without `--force` (exit code 1, `[CONFIG_EXISTS]` otherwise).

### `vibeguard scan [dir] [--json]`

Detects project languages/frameworks/package manager, indexes eligible files, and runs the bundled analyzers. JSON output includes findings and per-analyzer `passed`, `failed`, or `skipped` status; the command exits non-zero if an applicable analyzer fails. Findings are deduplicated only when rule, title, and precise location match.

### `vibeguard config [dir] [--json]`

Shows the resolved configuration — the file's contents when `.vibeguardrc.json` exists, or the defaults when it doesn't (clearly labeled).

### Configuration file

`.vibeguardrc.json` is validated strictly (unknown keys are rejected):

```json
{
  "version": 1,
  "scan": {
    "exclude": ["src/generated/**"]
  }
}
```

### Behavior notes

- **Implicit vs. explicit directories.** Without `[dir]`, VibeGuard walks up to the nearest ancestor with a `package.json`. With an explicit `[dir]`, that exact directory must contain a `package.json` — ancestors are never adopted.
- **Git-ignored files are skipped**, so build output is not reported. Changing ignore rules is rejected by `verify`.
- **Sensitive files are never indexed or read.** `.env*`, private keys (`id_rsa`, `*.pem`, `*.key`, `*.pfx`, …), `.npmrc`, cloud credential files, and `*.tfvars` are skipped and reported by name only. Their contents never reach AI providers.
- **Errors are structured.** Failures print `[CODE] message` with codes like `NO_PROJECT`, `INVALID_PACKAGE_JSON`, `INVALID_CONFIG`, `CONFIG_EXISTS`, and exit `1`.

## Current scan checks

- **ESLint** — bundled recommended JavaScript and TypeScript rules for `.js`, `.jsx`, `.ts` and `.tsx`, plus `eslint-plugin-react-hooks` in React projects; does not load the project's ESLint config.
- **TypeScript** — compiler diagnostics using the project `tsconfig.json` when available; never emits build files.
- **Secrets** — pattern checks for common tokens and credentials in indexed JavaScript/TypeScript source. Matches are marked `suspected`; all matched values on each evidence line are redacted.
- **Dependencies** — npm or pnpm audit when dependencies are present and the matching lockfile is indexed. Audit findings may require registry/network access; failed checks are reported as failed, not as zero vulnerabilities.
- **React checks** — syntax-tree checks for missing list keys, mutation of `useState` values, effects that never clean up, raw HTML injection, images without `alt`, mouse-only click handlers and inline function props. Marked `suspected`.
- **App safety** — secrets given a browser-visible name such as `NEXT_PUBLIC_…SERVICE_ROLE…`, and Supabase tables in `supabase/**/*.sql` without row level security, policies that let anyone write, webhooks that never check the sender and redirects taken straight from the query string. Marked `suspected`; `.env` files are still never read.
- **Node heuristics** — regex-based checks for blocking operations. Marked `suspected`; not runtime measurements.
- **Health score** — 0 to 100. Each rule counts once at its worst severity, and repeats add progressively less. Secret matches in test and fixture files are rated low.
- **Bundle heuristics** — selected large-dependency and asset-import hints, also marked `suspected`.

`scan` never modifies source files. AI use is limited to the optional `--explain` flag. JSON output is available with `--json`.

## Repository structure

```
packages/
  cli/          Commander-based CLI entry point (@closed-door/cli → `vibeguard`)
  core/         Shared types and project intelligence (@closed-door/core)
  analyzers/    ESLint, TypeScript, security, and heuristic checks (@closed-door/analyzers)
  ai/           Provider key resolution only; AI diagnosis is not implemented
  repair/       Safety classification only; patch application is not implemented
  reports/      Report format definitions only; report generation is not implemented
```

## Requirements

- Node.js 22.13+
- pnpm 12+ (`corepack enable`)

## Development

```bash
pnpm install          # install dependencies
pnpm build            # compile all packages (TypeScript project references)
pnpm test             # run all unit tests (Vitest)
pnpm lint             # ESLint (flat config, strict rules)
pnpm format           # Prettier check + write
pnpm test:coverage    # unit tests with coverage report
```

Local CLI during development:

```bash
pnpm build && node packages/cli/dist/index.js --help
```

`pnpm build:standalone` replaces `packages/cli/dist/index.js` with a bundled, installable entry point. `npm pack` runs this automatically through `prepack`, so the published tarball never depends on sibling workspace packages.

## Contributing

PRs must come from a feature branch and pass CI (lint, typecheck build, tests). Please open an issue for bugs with a minimal reproduction before submitting a fix. See the templates in [`.github/`](.github/) for details.

- [Engineering instructions and standards](.github/CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)

## License

[Apache-2.0](LICENSE)

## Roadmap

| Phase | Scope                                                     | Status                                   |
| ----- | --------------------------------------------------------- | ---------------------------------------- |
| 0     | Monorepo foundation (TS, ESLint, Vitest, CI)              | ✅ Done                                  |
| 1     | CLI, project intelligence, `.vibeguardrc.json`            | ✅ Done                                  |
| 2     | Static analysis & bug detection (ESLint, TSC API)         | ✅ Prototype implemented                 |
| 3     | Security & dependency auditing                            | ✅ Prototype implemented                 |
| 4     | Performance analysis                                      | ⚠️ Heuristic prototype only              |
| 5     | Unified issue engine                                      | ⚠️ Basic exact deduplication implemented |
| 6     | AI reasoning engine (OpenAI / Gemini / DeepSeek / Ollama) | Not implemented                          |
| 7     | Autonomous repair engine                                  | Not implemented                          |
| 8     | Prompt generator for external AI agents                   | Not implemented                          |
| 9     | Verification & report-file generation                     | Not implemented                          |
| 10    | Integration, optimization, npm release                    | Planned                                  |
