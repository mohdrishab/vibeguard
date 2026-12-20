import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { createTestProject } from '@closed-door/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { hookSessionStart, hookStop, installHook } from './hook.js';

const disposables: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(disposables.splice(0).map((dispose) => dispose()));
});

async function fixture(): Promise<string> {
  const project = await createTestProject({
    'package.json': JSON.stringify({ name: 'hook-fixture', version: '1.0.0' }),
    'src/a.js': 'export const a = 1;\n',
  });
  disposables.push(project.dispose);
  return project.root;
}

function recorder() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { log: (m: string) => out.push(m), error: (m: string) => err.push(m) } };
}

describe('hookStop', () => {
  it('blocks once on a bad change, then only warns, and clears when fixed', async () => {
    const root = await fixture();
    const args = { root, scripts: false };
    const put = (text: string) => writeFile(path.join(root, 'src/a.js'), text, 'utf8');
    const first = recorder();
    await hookSessionStart(first.io, args);
    expect(await hookStop(first.io, args, false)).toBe(0);

    await put('export const a = missing;\n');
    const blocked = recorder();
    expect(await hookStop(blocked.io, args, false)).toBe(2);
    expect(blocked.err.join()).toContain('no-undef');

    const again = recorder();
    expect(await hookStop(again.io, args, true)).toBe(0);
    expect(JSON.parse(again.out.join())).toHaveProperty('systemMessage');

    await put('export const a = 2;\n');
    expect(await hookStop(recorder().io, args, false)).toBe(0);
  });
});

describe('installHook', () => {
  it('keeps existing settings and does not duplicate on reinstall', async () => {
    const root = await fixture();
    const file = path.join(root, '.claude/settings.json');
    await mkdir(path.dirname(file));
    const mine = { hooks: [{ type: 'command', command: 'echo mine' }] };
    await writeFile(file, JSON.stringify({ model: 'x', hooks: { Stop: [mine] } }), 'utf8');

    await installHook(recorder().io, { root, scripts: true });
    await installHook(recorder().io, { root, scripts: false });

    const settings = JSON.parse(await readFile(file, 'utf8'));
    expect(settings.model).toBe('x');
    expect(settings.hooks.Stop).toHaveLength(2);
    expect(settings.hooks.Stop[0]).toEqual(mine);
    expect(settings.hooks.Stop[1].hooks[0].command).toBe('vibeguard hook stop --no-scripts');
    expect(settings.hooks.SessionStart).toHaveLength(1);
  });

  it('refuses to overwrite settings it cannot parse', async () => {
    const root = await fixture();
    await mkdir(path.join(root, '.claude'));
    const file = path.join(root, '.claude/settings.json');
    await writeFile(file, '{ // comment', 'utf8');

    await expect(installHook(recorder().io, { root, scripts: true })).rejects.toThrow(
      'INVALID_SETTINGS',
    );
    expect(await readFile(file, 'utf8')).toBe('{ // comment');
  });
});
