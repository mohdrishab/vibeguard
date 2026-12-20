import { readFileSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';

import { computeFixes } from '@closed-door/analyzers';
import type { FileFix } from '@closed-door/analyzers';
import { analyzeProjectDetailed, defaultConfig, loadConfig } from '@closed-door/core';

import type { Io } from '../io.js';
import { capture, compare } from '../verify.js';
import { printVerdict } from './verify.js';

export interface FixArgs {
  readonly root: string;
  /** Write the fixes. Without it the command only previews them. */
  readonly apply: boolean;
  /** Run the project's typecheck, build and test scripts while verifying. */
  readonly scripts?: boolean;
}

export interface FixResult {
  /** Files with fixes (previewed, or written and kept). */
  readonly files: number;
  /** False when the applied fixes failed verification and were undone. */
  readonly ok: boolean;
}

/** Minimal line diff: lines only in `before` as "-", only in `after` as "+". */
export function simpleDiff(before: string, after: string): string[] {
  const a = before.split('\n');
  const b = after.split('\n');
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (j < b.length && !a.slice(i).includes(b[j] ?? '')) {
      out.push(`+ ${b[j] ?? ''}`);
      j += 1;
    } else {
      out.push(`- ${a[i] ?? ''}`);
      i += 1;
    }
  }
  return out;
}

/** Puts back originals, leaving alone any file someone else has since edited. */
function restore(fixes: readonly FileFix[]): void {
  for (const fix of fixes) {
    if (readFileSync(fix.absolutePath, 'utf8') === fix.after) {
      writeFileSync(fix.absolutePath, fix.before, 'utf8');
    }
  }
}

/** Writes the fixes, verifies them and undoes them if verification fails. */
async function applyVerified(
  io: Io,
  root: string,
  fixes: readonly FileFix[],
  scripts: boolean,
): Promise<boolean> {
  const options = {
    root,
    scripts,
    onCheck: (command: string) => io.log(`Running ${command}…`),
  };
  io.log('Checking the project before applying…');
  const before = await capture(options);

  const interrupted = (): void => {
    restore(fixes);
    process.exit(130);
  };
  process.once('SIGINT', interrupted);
  let keep = false;
  try {
    for (const fix of fixes) {
      // The checks above take time; never overwrite an edit made meanwhile.
      if ((await readFile(fix.absolutePath, 'utf8')) !== fix.before) {
        throw new Error(`[CHANGED] ${fix.file} changed during the check; run fix again.`);
      }
      await writeFile(fix.absolutePath, fix.after, 'utf8');
    }
    io.log('Verifying the fixes…');
    const verdict = compare(before, await capture(options));
    printVerdict(io, verdict);
    keep = verdict.ok;
    return keep;
  } finally {
    process.removeListener('SIGINT', interrupted);
    if (!keep) {
      restore(fixes);
      io.log('Your files were restored.');
    }
  }
}

/** Previews (default) or applies and verifies ESLint's safe auto-fixes. */
export async function runFix(io: Io, args: FixArgs): Promise<FixResult> {
  // Same excludes as `scan`, so --apply never edits a file the user left out.
  const resolved = await loadConfig(args.root);
  const exclude = resolved?.config.scan.exclude ?? defaultConfig().scan.exclude;
  const { project } = await analyzeProjectDetailed(args.root, { exclude });
  const fixes = await computeFixes(project);
  if (fixes.length === 0) {
    io.log('No auto-fixable problems found.');
    return { files: 0, ok: true };
  }
  for (const fix of fixes) {
    io.log(`--- ${fix.file}`);
    for (const line of simpleDiff(fix.before, fix.after)) {
      io.log(line);
    }
  }
  if (!args.apply) {
    io.log(`${fixes.length} file(s) can be fixed. Re-run with --apply to write the changes.`);
    return { files: fixes.length, ok: true };
  }
  const ok = await applyVerified(io, args.root, fixes, args.scripts ?? true);
  if (ok) {
    io.log(`Applied fixes to ${fixes.length} file(s).`);
  }
  return { files: ok ? fixes.length : 0, ok };
}
