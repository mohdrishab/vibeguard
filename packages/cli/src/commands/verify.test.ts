import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { createTestProject } from '@closed-door/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { capture, compare } from '../verify.js';
import { runFix } from './fix.js';
import { runVerify } from './verify.js';

const disposables: Array<() => Promise<void>> = [];
const quiet = { log: () => undefined, error: () => undefined };

afterEach(async () => {
  await Promise.all(disposables.splice(0).map((dispose) => dispose()));
});

async function fixture(files: Record<string, string>): Promise<string> {
  const project = await createTestProject({
    'package.json': JSON.stringify({ name: 'verify-fixture', version: '1.0.0' }),
    ...files,
  });
  disposables.push(project.dispose);
  return project.root;
}

const put = (root: string, file: string, text: string) =>
  writeFile(path.join(root, file), text, 'utf8');

async function verdictAfter(change: (root: string) => Promise<void>) {
  const root = await fixture({
    'src/a.js': 'export const a = missing;\n',
    'src/a.test.js': 'export const t = 1;\n',
    'tsconfig.json': '{}',
  });
  const before = await capture({ root, scripts: false });
  await change(root);
  return compare(before, await capture({ root, scripts: false }));
}

describe('verify', () => {
  it('accepts a real fix, even when lines move', async () => {
    const verdict = await verdictAfter((root) =>
      put(root, 'src/a.js', '// fixed\nexport const a = 1;\n'),
    );
    expect(verdict).toMatchObject({ ok: true, resolved: 1 });
  });

  it.each([
    ['a new finding', 'src/a.js', 'export const a = other;\nexport const b = /x   y/;\n'],
    ['a silenced warning', 'src/a.js', '/* eslint-disable */\nexport const a = missing;\n'],
    ['a skipped test', 'src/a.test.js', 'it.skip("x", () => {});\n'],
    ['loosened config', 'tsconfig.json', '{"compilerOptions":{"strict":false}}'],
    ['hiding a file from the scan', '.gitignore', 'src/a.js\n'],
  ])('rejects %s', async (_name, file, text) => {
    expect((await verdictAfter((root) => put(root, file, text))).ok).toBe(false);
  });

  it('rejects a removed test file', async () => {
    const verdict = await verdictAfter((root) => rm(path.join(root, 'src/a.test.js')));
    expect(verdict.problems).toEqual(['Test file removed: src/a.test.js']);
  });

  it('needs a baseline, then passes on unchanged code', async () => {
    const root = await fixture({ 'src/a.js': 'export const a = 1;\n' });
    const args = { root, scripts: false, json: false };
    await expect(runVerify(quiet, { ...args, baseline: false })).rejects.toThrow('NO_BASELINE');
    await runVerify(quiet, { ...args, baseline: true });
    expect(await runVerify(quiet, { ...args, baseline: false })).toBe(true);
  });

  it('undoes an auto-fix that breaks the project tests', { timeout: 60_000 }, async () => {
    const source = 'export const pattern = /find   me/;\n';
    // The "test" passes only while the original spacing is intact.
    const check =
      "process.exit(require('fs').readFileSync('src/b.js','utf8').includes('   ') ? 0 : 1);";
    const root = await fixture({
      'package.json': JSON.stringify({
        name: 'verify-fixture',
        version: '1.0.0',
        scripts: { test: 'node check.cjs' },
      }),
      'check.cjs': check,
    });
    await mkdir(path.join(root, 'src'), { recursive: true });
    await put(root, 'src/b.js', source);

    const result = await runFix(quiet, { root, apply: true });

    expect(result).toEqual({ files: 0, ok: false });
    expect(await readFile(path.join(root, 'src/b.js'), 'utf8')).toBe(source);
  });
});
