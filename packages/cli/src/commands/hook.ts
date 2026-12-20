/**
 * Claude Code integration: `SessionStart` records a baseline and `Stop`
 * verifies the agent's changes against it, handing rejections back to it.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { AnalyzerRegistry } from '@closed-door/analyzers';

import type { Io } from '../io.js';
import { capture, compare, fingerprint, readBaseline, saveBaseline } from '../verify.js';

export interface HookArgs {
  readonly root: string;
  readonly scripts: boolean;
  readonly registry?: AnalyzerRegistry;
}

interface HookEntry {
  readonly matcher?: string;
  readonly hooks: readonly { type: 'command'; command: string; timeout: number }[];
}

const SETTINGS_FILE = join('.claude', 'settings.json');
/** Seconds; a scan plus three project scripts can take a while. */
const TIMEOUT = 900;

/** Adds the two hooks to the project's settings, keeping everything else. */
export async function installHook(io: Io, args: HookArgs): Promise<void> {
  const path = join(args.root, SETTINGS_FILE);
  const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return '{}';
    }
    throw error;
  });
  let settings: { hooks?: Record<string, HookEntry[]> };
  try {
    settings = JSON.parse(text) as typeof settings;
  } catch {
    throw new Error(`[INVALID_SETTINGS] ${SETTINGS_FILE} is not valid JSON; it was not changed.`);
  }

  const flag = args.scripts ? '' : ' --no-scripts';
  const wanted = [
    // Not on resume or compact: that would accept the changes made so far.
    { event: 'SessionStart', name: 'session-start', matcher: 'startup|clear' },
    { event: 'Stop', name: 'stop' },
  ];
  const hooks = (settings.hooks ??= {});
  for (const { event, name, matcher } of wanted) {
    const command = `vibeguard hook ${name}`;
    // Replace an earlier install, so changing --no-scripts takes effect.
    const others = (hooks[event] ?? []).filter(
      (entry) => !entry.hooks.some((hook) => hook.command.startsWith(command)),
    );
    hooks[event] = [
      ...others,
      {
        ...(matcher === undefined ? {} : { matcher }),
        hooks: [{ type: 'command', command: `${command}${flag}`, timeout: TIMEOUT }],
      },
    ];
  }
  await mkdir(join(args.root, '.claude'), { recursive: true });
  await writeFile(path, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  io.log(`Hook installed in ${path}`);
  io.log('It needs `vibeguard` on your PATH and takes effect in new Claude Code sessions.');
}

/** Stdout from this hook is added to the agent's context. */
export async function hookSessionStart(io: Io, args: HookArgs): Promise<void> {
  await saveBaseline(args.root, await capture(args));
  io.log('VibeGuard recorded a baseline. Your changes are verified when you finish.');
}

/**
 * Returns the exit code Claude Code expects: 2 keeps the agent working and
 * shows it stderr. It blocks only once per turn (`alreadyBlocked`), so an
 * agent that cannot fix something is not trapped in a loop.
 */
export async function hookStop(io: Io, args: HookArgs, alreadyBlocked: boolean): Promise<number> {
  const before = await readBaseline(args.root).catch(() => undefined);
  if (before === undefined) {
    await saveBaseline(args.root, await capture(args));
    return 0;
  }
  // A turn that changed nothing should cost nothing.
  if (before.fingerprint === (await fingerprint(args.root))) {
    return 0;
  }
  const after = await capture({
    ...args,
    scripts: args.scripts && Object.keys(before.checks).length > 0,
  });
  const verdict = compare(before, after);
  if (verdict.ok) {
    // Only verified work moves the baseline forward.
    await saveBaseline(args.root, after);
    return 0;
  }
  const problems = verdict.problems.map((problem) => `- ${problem}`).join('\n');
  if (alreadyBlocked) {
    io.log(
      JSON.stringify({ systemMessage: `VibeGuard still rejects these changes:\n${problems}` }),
    );
    return 0;
  }
  io.error(
    `VibeGuard rejected your changes:\n${problems}\n` +
      'Fix the cause. Do not silence warnings, skip or delete tests, or change configuration to pass. ' +
      'If a problem is intentional, tell the user instead.',
  );
  return 2;
}
