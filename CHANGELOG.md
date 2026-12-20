# Changelog

All notable changes to VibeGuard are documented here.

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) (adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)).

## [0.3.2] — 2026-12-20

### Added

- Checks for live Stripe keys, Supabase policies that let anyone write, webhooks that do not verify the sender and open redirects.

## [0.3.1] — 2026-12-20

### Added

- Checks for secrets exposed to the browser through a public variable prefix, and for Supabase tables without row level security.
- React checks for effects that never clean up, images without `alt` and mouse-only click handlers.

### Fixed

- Files ignored by Git are no longer scanned, so generated build output is not reported.
- JSON-LD that escapes `<` is no longer reported as unsafe HTML.

## [0.3.0] — 2026-12-20

### Added

- `verify`: records a baseline, then rejects changes that add findings, break `typecheck`, `build` or `test`, silence warnings, remove or skip tests, or change check configuration.
- `hook install`: runs that verification automatically in Claude Code.
- `fix`: ESLint safe auto-fixes, verified and undone on failure.
- `watch`, HTML, Markdown and JSON reports, a 0-100 health score, scan history, AI fix prompts and optional `--explain`.
- React hooks rules through `eslint-plugin-react-hooks`.

### Changed

- React checks read the syntax tree instead of matching text, and add a raw HTML injection check. The empty `useEffect` dependency check was removed.
- Secret matches in test and fixture files are rated low.
- `==` is now reported.

### Fixed

- `.jsx` files are now linted.

## [0.2.4] — 2026-12-03

### Fixed

- Full-stack projects are detected as both Node.js and React, so React analyzers now run on SSR and monorepo apps that start Node directly.

### Changed

- The published CLI is self-contained: the internal core and analyzer packages are bundled into a single entry point, so `npm i -g @closed-door/cli` no longer requires sibling `@closed-door/*` packages.
- The published tarball contains only the bundled CLI entry point.

## [0.2.2] — 2026-11-28

### Fixed

- Published manifests no longer contain unresolved `workspace:*` dependency ranges, so a clean `npm i @closed-door/cli` installs correctly. (0.2.1 must be published with `pnpm publish`, not `npm publish`.)

## [0.2.1] — 2026-11-28

### Fixed

- `scan` no longer crashes with `ruleId.localeCompare is not a function` when `npm audit` returns numeric advisory ids.
- Numeric audit advisory ids are normalized to string rule ids when building findings.
- `--version` now reports the published package version instead of a stale hard-coded `0.1.0`.
- The TypeScript analyzer no longer reports diagnostics from `node_modules`, build output, or other files outside the scan index.
- A `tsconfig.json` with no compiler options no longer falls back to bare TypeScript defaults, which produced false positives such as `TS1259`.

## [0.1.0] — unreleased

### Added

- pnpm monorepo workspace with six packages: `cli`, `core`, `analyzers`, `ai`, `repair`, `reports`.
- Strict TypeScript configuration with project-reference builds (`tsc -b`).
- ESLint (flat config) and Prettier tooling.
- Vitest unit-test setup with coverage reporting.
- GitHub Actions CI workflow (Node 22/24 matrix: lint, format check, build, tests).
- Apache-2.0 license, issue/PR templates, contributing guide.
- CLI skeleton: `vibeguard --version` and `vibeguard --help`.
- Shared type contracts: `Issue`, `ProjectInfo`, severity model.
- Analyzer contract and `AnalyzerRegistry`.
- AI provider contract with environment-based API-key resolution.
- Repair safety-level model (`safe` / `moderate` / `dangerous`).
- Report format contract (`html` / `json` / `markdown`).

- Project intelligence (`@closed-door/core`): project root detection (ancestor walk for implicit cwd, exact-directory policy for explicit `[dir]`), package manager detection (`packageManager` field > lockfile priority > npm default), language family detection with deterministic ordering, framework detection (React, Next.js, Vite, Node.js), full project analyzer (`analyzeProject`/`analyzeProjectDetailed`) with frozen `ProjectInfo` incl. entry points and config inventory.
- File indexing with default excludes (`node_modules`, `.git`, `dist`, `build`, `coverage`, framework caches), user excludes, POSIX-path normalization, deterministic sort, and no symlink traversal.
- Sensitive-file policy: `.env*`, private keys and key stores, registry/cloud credentials, and `*.tfvars` are never indexed or read — names are reported only.
- Structured errors (`VibeGuardError`) with stable codes: `NO_PROJECT`, `INVALID_PACKAGE_JSON`, `INVALID_CONFIG`, `CONFIG_EXISTS`.
- Strictly validated `.vibeguardrc.json` (`version: 1`, strict-object schema via zod) with defaults, atomic non-overwrite writes (`CONFIG_EXISTS` without `--force`), and `serializeConfig` stability.
- CLI commands: `vibeguard init [dir] [--force] [--json]`, `vibeguard scan [dir] [--json]`, `vibeguard config [dir] [--json]` with human and machine output modes.
- Injectable I/O layer, TTY-aware spinner (silent in non-TTY for deterministic output), chalk-formatted human summaries.
- `[CODE] message` error rendering with exit code 1.
