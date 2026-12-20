import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** One saved scan. Counts only: no finding text or code is stored. */
export interface HistoryEntry {
  readonly timestamp: string;
  readonly healthScore: number;
  readonly findings: number;
  readonly bySeverity: Readonly<Record<string, number>>;
}

const HISTORY_DIR = '.vibeguard';
const HISTORY_FILE = 'history.json';
const MAX_ENTRIES = 100;

export async function readHistory(root: string): Promise<HistoryEntry[]> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(root, HISTORY_DIR, HISTORY_FILE), 'utf8'),
    );
    return Array.isArray(parsed) ? (parsed as HistoryEntry[]) : [];
  } catch {
    return [];
  }
}

export async function appendHistory(root: string, entry: HistoryEntry): Promise<void> {
  const entries = [...(await readHistory(root)), entry].slice(-MAX_ENTRIES);
  await mkdir(join(root, HISTORY_DIR), { recursive: true });
  await writeFile(
    join(root, HISTORY_DIR, HISTORY_FILE),
    `${JSON.stringify(entries, null, 2)}\n`,
    'utf8',
  );
}
