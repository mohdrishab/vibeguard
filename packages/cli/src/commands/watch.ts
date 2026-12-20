import { watch } from 'node:fs';

import type { Io } from '../io.js';
import { runScan } from './scan.js';
import type { ScanArgs } from './scan.js';

/** Paths whose changes never trigger a re-scan. */
const IGNORED = /(^|[\\/])(node_modules|\.git|\.vibeguard|coverage|dist)([\\/]|$)/;
const DEBOUNCE_MS = 400;

/**
 * Scans once, then re-scans after each burst of file changes until Ctrl+C.
 * Scan errors are printed and the watcher keeps running.
 */
export async function runWatch(io: Io, args: ScanArgs): Promise<void> {
  await runScan(io, args);
  io.log('Watching for changes. Press Ctrl+C to stop.');

  let timer: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<void> = Promise.resolve();

  const scheduleScan = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      queue = queue
        .then(() => runScan(io, args).then(() => undefined))
        .catch((error: unknown) => {
          io.error(`Scan failed: ${error instanceof Error ? error.message : String(error)}`);
        })
        .then(() => io.log('Watching for changes…'));
    }, DEBOUNCE_MS);
  };

  const watcher = watch(args.root, { recursive: true }, (_event, file) => {
    if (file !== null && IGNORED.test(String(file))) {
      return;
    }
    scheduleScan();
  });

  await new Promise<void>((resolve) => {
    const stop = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      watcher.close();
      resolve();
    };
    process.once('SIGINT', stop);
  });
}
