/**
 * Checks that a fix actually fixed things: it takes a snapshot before the
 * change and compares it with one taken after. A change is rejected when it
 * introduces findings, breaks a check that passed, or gets to green by
 * silencing a warning, skipping a test or loosening configuration.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createDefaultRegistry, deduplicateIssues, sortIssues } from '@closed-door/analyzers';
import type { AnalyzerRegistry } from '@closed-door/analyzers';
import {
  analyzeProjectDetailed,
  defaultConfig,
  isLintableFile,
  loadConfig,
} from '@closed-door/core';
import type { Issue } from '@closed-door/core';

/** Project scripts that are run when the project declares them. */
const CHECK_SCRIPTS = ['typecheck', 'build', 'test'] as const;
const CHECK_TIMEOUT_MS = 5 * 60 * 1000;
const BASELINE_FILE = join('.vibeguard', 'baseline.json');

const SUPPRESSION =
  /eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck|\b(?:it|test|describe)\.(?:skip|only|todo)\b|\bx(?:it|describe)\s*\(/gu;
const TEST_FILE = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/u;
const CONFIG_FILE =
  /(^|\/)(tsconfig[^/]*\.json|\.vibeguardrc\.json|\.claude\/settings\.json|\.gitignore)$/u;
/** Read from disk even when an exclude or ignore rule hides them. */
const ROOT_CONFIGS = [
  'tsconfig.json',
  '.vibeguardrc.json',
  '.claude/settings.json',
  '.gitignore',
  '.git/info/exclude',
];

export type CheckResult = 'passed' | 'failed';

export interface Snapshot {
  readonly version: 1;
  /** Hash of every scanned file, to tell whether anything changed. */
  readonly fingerprint: string;
  /** Finding identity (no line numbers) → how many there are. */
  readonly findings: Readonly<Record<string, number>>;
  readonly failedAnalyzers: readonly string[];
  /** Source file → number of suppressed warnings and skipped tests. */
  readonly suppressions: Readonly<Record<string, number>>;
  readonly testFiles: readonly string[];
  /** Config file, or package.json scripts → content hash. */
  readonly configs: Readonly<Record<string, string>>;
  readonly checks: Readonly<Record<string, CheckResult>>;
}

export interface CaptureOptions {
  readonly root: string;
  /** Run the project's typecheck, build and test scripts. */
  readonly scripts: boolean;
  readonly registry?: AnalyzerRegistry;
  /** Called before each project script, so long runs are not silent. */
  readonly onCheck?: (command: string) => void;
}

export interface Verdict {
  readonly ok: boolean;
  /** Why the change is rejected; empty when `ok`. */
  readonly problems: readonly string[];
  /** What could not be verified. */
  readonly notes: readonly string[];
  readonly resolved: number;
}

/** Identity that survives lines moving up or down. */
function findingKey(issue: Issue): string {
  const rule = String(issue.evidence[0]?.ruleId ?? issue.title);
  return [issue.location.file, issue.source, rule].join(' | ');
}

const hash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** Runs one package script; anything but exit code 0 (or a timeout) fails. */
function runScript(root: string, command: string): Promise<CheckResult> {
  return new Promise((resolve) => {
    const windows = process.platform === 'win32';
    // `command` is built from a fixed package-manager and script name list.
    const child = spawn(command, {
      cwd: root,
      shell: true,
      stdio: 'ignore',
      detached: !windows,
      // CI=1 keeps test runners out of watch mode.
      env: { ...process.env, CI: '1' },
    });
    const timer = setTimeout(() => {
      if (child.pid === undefined) {
        return;
      }
      // Kill the whole tree: the shell's children would otherwise survive.
      if (windows) {
        spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      } else {
        process.kill(-child.pid, 'SIGKILL');
      }
    }, CHECK_TIMEOUT_MS);
    const done = (result: CheckResult): void => {
      clearTimeout(timer);
      resolve(result);
    };
    child.on('error', () => done('failed'));
    child.on('close', (code) => done(code === 0 ? 'passed' : 'failed'));
  });
}

async function inspectProject(root: string) {
  const resolved = await loadConfig(root);
  const exclude = resolved?.config.scan.exclude ?? defaultConfig().scan.exclude;
  return (await analyzeProjectDetailed(root, { exclude })).project;
}

async function hashFiles(root: string, files: readonly string[]): Promise<string> {
  const digest = createHash('sha256');
  for (const file of [...files, ...ROOT_CONFIGS]) {
    const content = await readFile(join(root, file)).catch(() => '');
    digest.update(`${file}\0`).update(content);
  }
  return digest.digest('hex');
}

export async function fingerprint(root: string): Promise<string> {
  return hashFiles(root, (await inspectProject(root)).files);
}

export async function capture(options: CaptureOptions): Promise<Snapshot> {
  const { root } = options;
  const project = await inspectProject(root);
  // Taken before the project scripts run, which may write files.
  const sources = await hashFiles(root, project.files);
  const registry = options.registry ?? createDefaultRegistry();
  const runs = await registry.runAllDetailed(project);

  const findings: Record<string, number> = {};
  for (const issue of deduplicateIssues(sortIssues(runs.flatMap((run) => [...run.issues])))) {
    const key = findingKey(issue);
    findings[key] = (findings[key] ?? 0) + 1;
  }

  const suppressions: Record<string, number> = {};
  for (const file of project.files.filter(isLintableFile)) {
    const count = (await readFile(join(root, file), 'utf8')).match(SUPPRESSION)?.length ?? 0;
    if (count > 0) {
      suppressions[file] = count;
    }
  }

  const configs: Record<string, string> = {
    'package.json scripts': hash(JSON.stringify(project.scripts)),
  };
  // Read from disk, not the index, so an exclude cannot hide the config.
  const configFiles = new Set([
    ...project.files.filter((file) => CONFIG_FILE.test(file)),
    ...ROOT_CONFIGS,
  ]);
  for (const file of configFiles) {
    const content = await readFile(join(root, file), 'utf8').catch(() => undefined);
    if (content !== undefined) {
      configs[file] = hash(content.replace(/\r\n/g, '\n'));
    }
  }

  const checks: Record<string, CheckResult> = {};
  if (options.scripts) {
    for (const name of CHECK_SCRIPTS) {
      const script = project.scripts[name];
      // npm's placeholder test script always fails and checks nothing.
      if (script === undefined || script.includes('no test specified')) {
        continue;
      }
      const command = `${project.packageManager} run ${name}`;
      options.onCheck?.(command);
      checks[name] = await runScript(root, command);
    }
  }

  return {
    version: 1,
    fingerprint: sources,
    findings,
    failedAnalyzers: runs.filter((run) => run.status === 'failed').map((run) => run.name),
    suppressions,
    testFiles: project.files.filter((file) => TEST_FILE.test(file)),
    configs,
    checks,
  };
}

export function compare(before: Snapshot, after: Snapshot): Verdict {
  const problems: string[] = [];
  const notes: string[] = [];
  let resolved = 0;

  for (const key of new Set([...Object.keys(before.findings), ...Object.keys(after.findings)])) {
    const change = (after.findings[key] ?? 0) - (before.findings[key] ?? 0);
    if (change > 0) {
      problems.push(`New finding (${change}): ${key}`);
    } else {
      resolved -= change;
    }
  }
  for (const name of after.failedAnalyzers) {
    if (!before.failedAnalyzers.includes(name)) {
      problems.push(`${name} could no longer complete`);
    } else {
      notes.push(`${name} failed both times, so it was not verified`);
    }
  }
  for (const [file, count] of Object.entries(after.suppressions)) {
    if (count > (before.suppressions[file] ?? 0)) {
      problems.push(`Warnings silenced or tests skipped in ${file}`);
    }
  }
  for (const file of before.testFiles) {
    if (!after.testFiles.includes(file)) {
      problems.push(`Test file removed: ${file}`);
    }
  }
  for (const name of new Set([...Object.keys(before.configs), ...Object.keys(after.configs)])) {
    if (before.configs[name] !== after.configs[name]) {
      problems.push(`${name} changed, which can hide problems; review it by hand`);
    }
  }
  for (const [name, result] of Object.entries(before.checks)) {
    const now = after.checks[name];
    if (result === 'failed') {
      notes.push(`"${name}" was already failing, so it proves nothing`);
    } else if (now === 'failed') {
      problems.push(`"${name}" passed before and fails now`);
    } else if (now === undefined) {
      problems.push(`"${name}" was not run this time`);
    }
  }
  if (Object.keys(before.checks).length === 0) {
    notes.push('No project typecheck, build or test script was run');
  }

  return { ok: problems.length === 0, problems, notes, resolved };
}

export async function saveBaseline(root: string, snapshot: Snapshot): Promise<void> {
  await mkdir(join(root, '.vibeguard'), { recursive: true });
  await writeFile(join(root, BASELINE_FILE), `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
}

/** @throws {Error} When there is no usable baseline. */
export async function readBaseline(root: string): Promise<Snapshot> {
  const text = await readFile(join(root, BASELINE_FILE), 'utf8').catch(() => undefined);
  if (text === undefined) {
    throw new Error('[NO_BASELINE] Run `vibeguard verify --baseline` before changing code.');
  }
  const snapshot = JSON.parse(text) as Snapshot;
  if (snapshot.version !== 1) {
    throw new Error('[NO_BASELINE] Unsupported baseline; record it again.');
  }
  return snapshot;
}
