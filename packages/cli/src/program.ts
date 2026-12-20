import { Command } from 'commander';
import type { AnalyzerRegistry } from '@closed-door/analyzers';

import { runConfig } from './commands/config.js';
import { runInit } from './commands/init.js';
import { runScan } from './commands/scan.js';
import { runFix } from './commands/fix.js';
import { runWatch } from './commands/watch.js';
import { runVerify } from './commands/verify.js';
import { hookSessionStart, hookStop, installHook } from './commands/hook.js';
import { parseReportFormat } from './report/render.js';
import { resolveCommandRoot, runAction } from './commands/util.js';
import { consoleIo } from './io.js';
import { runRepl } from './repl.js';
import type { Io } from './io.js';
import { VIBEGUARD_VERSION } from './version.js';

export interface ProgramOptions {
  /** Output channel; defaults to the real console (injectable in tests). */
  readonly io?: Io;
  /** Optional analyzer registry for embedding and deterministic tests. */
  readonly registry?: AnalyzerRegistry;
}

interface DirectoryOptions {
  readonly json: boolean;
}

interface ScanCliOptions extends DirectoryOptions {
  readonly report?: string;
  readonly out?: string;
  readonly prompts: boolean;
  readonly saveHistory: boolean;
  readonly explain: boolean;
  readonly fixPrompt: boolean;
}

interface InitOptions extends DirectoryOptions {
  readonly force: boolean;
}

/** The JSON Claude Code pipes to a hook; empty when run by hand. */
async function readHookInput(): Promise<{ cwd?: string; stop_hook_active?: boolean }> {
  if (process.stdin.isTTY === true) {
    return {};
  }
  let text = '';
  for await (const chunk of process.stdin) {
    text += String(chunk);
  }
  return text.trim() === '' ? {} : (JSON.parse(text) as { cwd?: string });
}

/**
 * Builds the root Commander program. Pure and side-effect free so it is
 * testable with an injected {@link Io}; `index.ts` performs the actual
 * `parseAsync` only when the CLI runs.
 */
export function createProgram(options: ProgramOptions = {}): Command {
  const io = options.io ?? consoleIo;

  const program = new Command();

  program
    .name('vibeguard')
    .description('Local-first JavaScript and TypeScript project scanner')
    .version(VIBEGUARD_VERSION, '-V, --version', 'output the version number');

  program
    .command('init [dir]')
    .description(
      'Detect the project stack, index files, and write .vibeguardrc.json (existing configs are never overwritten without --force)',
    )
    .option('--force', 'overwrite an existing .vibeguardrc.json', false)
    .option('--json', 'machine-readable JSON output', false)
    .action((dir: string | undefined, cmdOptions: InitOptions) =>
      runAction(io, async () => {
        const root = await resolveCommandRoot(dir);
        await runInit(io, {
          root,
          force: cmdOptions.force,
          json: cmdOptions.json,
        });
      }),
    );

  program
    .command('scan [dir]')
    .description(
      'Scan the project with bundled lint, type, security, and heuristic performance analyzers',
    )
    .option('--json', 'machine-readable JSON output', false)
    .option('--report <format>', 'write a report file: html, markdown or json')
    .option('--out <file>', 'report output path (default: vibeguard-report.<ext> in the project)')
    .option('--prompts', 'print a copy-paste AI fix prompt for each finding', false)
    .option(
      '--fix-prompt',
      'write one detailed prompt that tells an AI assistant how to fix every finding',
      false,
    )
    .option(
      '--explain',
      'AI root-cause explanation of top findings (Gemini key or local Ollama)',
      false,
    )
    .option(
      '--save-history',
      'save this scan to .vibeguard/history.json and show the change',
      false,
    )
    .action((dir: string | undefined, cmdOptions: ScanCliOptions) =>
      runAction(io, async () => {
        const root = await resolveCommandRoot(dir);
        const result = await runScan(io, {
          root,
          json: cmdOptions.json,
          prompts: cmdOptions.prompts,
          saveHistory: cmdOptions.saveHistory,
          explain: cmdOptions.explain,
          fixPrompt: cmdOptions.fixPrompt,
          ...(cmdOptions.report === undefined
            ? {}
            : { report: parseReportFormat(cmdOptions.report) }),
          ...(cmdOptions.out === undefined ? {} : { out: cmdOptions.out }),
          ...(options.registry === undefined ? {} : { registry: options.registry }),
        });
        if (!result.ok) {
          process.exitCode = 1;
        }
      }),
    );

  program
    .command('fix [dir]')
    .description(
      'Preview ESLint safe auto-fixes; --apply writes them, verifies them and undoes them on failure',
    )
    .option('--apply', 'write the fixes to disk', false)
    .option('--no-scripts', "do not run the project's typecheck, build and test scripts")
    .action((dir: string | undefined, cmdOptions: { apply: boolean; scripts: boolean }) =>
      runAction(io, async () => {
        const root = await resolveCommandRoot(dir);
        const result = await runFix(io, {
          root,
          apply: cmdOptions.apply,
          scripts: cmdOptions.scripts,
        });
        if (!result.ok) {
          process.exitCode = 1;
        }
      }),
    );

  program
    .command('verify [dir]')
    .description(
      "Check that changes (yours or an AI assistant's) broke nothing since `verify --baseline`",
    )
    .option('--baseline', 'record the current state before making changes', false)
    .option('--no-scripts', "do not run the project's typecheck, build and test scripts")
    .option('--json', 'machine-readable JSON output', false)
    .action(
      (
        dir: string | undefined,
        cmdOptions: { baseline: boolean; scripts: boolean; json: boolean },
      ) =>
        runAction(io, async () => {
          const root = await resolveCommandRoot(dir);
          const ok = await runVerify(io, {
            root,
            ...cmdOptions,
            ...(options.registry === undefined ? {} : { registry: options.registry }),
          });
          if (!ok) {
            process.exitCode = 1;
          }
        }),
    );

  const hook = program
    .command('hook')
    .description('Verify an AI agent automatically (Claude Code)');
  hook
    .command('install [dir]')
    .description('Add the verification hooks to .claude/settings.json in the project')
    .option('--no-scripts', "do not run the project's typecheck, build and test scripts")
    .action((dir: string | undefined, cmdOptions: { scripts: boolean }) =>
      runAction(io, async () => {
        const root = await resolveCommandRoot(dir);
        await installHook(io, { root, scripts: cmdOptions.scripts });
      }),
    );
  for (const name of ['session-start', 'stop'] as const) {
    hook
      .command(name)
      .description('Run by Claude Code, which sends event details on stdin')
      .option('--no-scripts', "do not run the project's typecheck, build and test scripts")
      .action((cmdOptions: { scripts: boolean }) =>
        runAction(io, async () => {
          const input = await readHookInput();
          const root = await resolveCommandRoot(process.env.CLAUDE_PROJECT_DIR ?? input.cwd);
          const args = {
            root,
            scripts: cmdOptions.scripts,
            ...(options.registry === undefined ? {} : { registry: options.registry }),
          };
          if (name === 'stop') {
            process.exitCode = await hookStop(io, args, input.stop_hook_active === true);
          } else {
            await hookSessionStart(io, args);
          }
        }),
      );
  }

  program
    .command('watch [dir]')
    .description('Re-scan the project whenever a source file changes (Ctrl+C to stop)')
    .action((dir: string | undefined) =>
      runAction(io, async () => {
        const root = await resolveCommandRoot(dir);
        await runWatch(io, { root, json: false, prompts: false, saveHistory: false });
      }),
    );

  program
    .command('repl')
    .description('Interactive in-terminal scan console with live progress and a diagnostic report')
    .action(() =>
      runAction(io, async () => {
        await runRepl({
          io,
          ...(options.registry === undefined ? {} : { registry: options.registry }),
        });
      }),
    );

  program
    .command('config [dir]')
    .description('Show the resolved .vibeguardrc.json (or the applied defaults when none exists)')
    .option('--json', 'machine-readable JSON output', false)
    .action((dir: string | undefined, cmdOptions: DirectoryOptions) =>
      runAction(io, async () => {
        const root = await resolveCommandRoot(dir);
        await runConfig(io, { root, json: cmdOptions.json });
      }),
    );

  // With no subcommand, enter the console on a TTY; keep CI/pipe output stable.
  program.action(() =>
    runAction(io, async () => {
      if (process.stdin.isTTY === true) {
        await runRepl({
          io,
          ...(options.registry === undefined ? {} : { registry: options.registry }),
        });
      } else {
        program.outputHelp();
      }
    }),
  );

  return program;
}
