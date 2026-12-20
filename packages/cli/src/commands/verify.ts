import type { AnalyzerRegistry } from '@closed-door/analyzers';

import type { Io } from '../io.js';
import { capture, compare, readBaseline, saveBaseline } from '../verify.js';
import type { Verdict } from '../verify.js';

export interface VerifyArgs {
  readonly root: string;
  /** Record the starting point instead of checking against it. */
  readonly baseline: boolean;
  readonly scripts: boolean;
  readonly json: boolean;
  readonly registry?: AnalyzerRegistry;
}

export function printVerdict(io: Io, verdict: Verdict): void {
  for (const note of verdict.notes) {
    io.log(`Note: ${note}`);
  }
  if (verdict.ok) {
    io.log(`Verified: ${verdict.resolved} finding(s) resolved and nothing new broke.`);
    return;
  }
  io.error(`Rejected (${verdict.problems.length} problem(s)):`);
  for (const problem of verdict.problems) {
    io.error(`  - ${problem}`);
  }
}

/** Returns false when the changes since the baseline are rejected. */
export async function runVerify(io: Io, args: VerifyArgs): Promise<boolean> {
  // Fail on a missing baseline before spending time on the checks.
  const before = args.baseline ? undefined : await readBaseline(args.root);
  const snapshot = await capture({
    root: args.root,
    // Run the same checks as the baseline did.
    scripts: args.scripts && (before === undefined || Object.keys(before.checks).length > 0),
    ...(args.registry === undefined ? {} : { registry: args.registry }),
    ...(args.json ? {} : { onCheck: (command) => io.log(`Running ${command}…`) }),
  });

  if (before === undefined) {
    await saveBaseline(args.root, snapshot);
    const total = Object.values(snapshot.findings).reduce((sum, count) => sum + count, 0);
    io.log(
      args.json
        ? JSON.stringify({ command: 'verify', baseline: true, findings: total }, null, 2)
        : `Baseline saved: ${total} finding(s). Make your changes, then run \`vibeguard verify\`.`,
    );
    return true;
  }

  const verdict = compare(before, snapshot);
  if (args.json) {
    io.log(JSON.stringify({ command: 'verify', ...verdict }, null, 2));
  } else {
    printVerdict(io, verdict);
  }
  return verdict.ok;
}
