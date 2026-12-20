import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { createTestProject } from '@closed-door/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { healthScore } from '../report/render.js';
import { runFix } from './fix.js';

const disposables: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(disposables.splice(0).map((dispose) => dispose()));
});

describe('runFix', () => {
  it('leaves user-excluded files untouched', async () => {
    const source = 'export const pattern = /find   me/;\n';
    const project = await createTestProject({
      'package.json': JSON.stringify({ name: 'fix-fixture', version: '1.0.0' }),
      '.vibeguardrc.json': JSON.stringify({ version: 1, scan: { exclude: ['generated/**'] } }),
      'generated/a.js': source,
      'src/b.js': source,
    });
    disposables.push(project.dispose);
    const io = { log: () => undefined, error: () => undefined };

    expect(await runFix(io, { root: project.root, apply: true })).toEqual({ files: 1, ok: true });
    expect(await readFile(path.join(project.root, 'generated/a.js'), 'utf8')).toBe(source);
    expect(await readFile(path.join(project.root, 'src/b.js'), 'utf8')).not.toBe(source);
  });
});

describe('healthScore', () => {
  const issue = (ruleId: string) =>
    ({ source: 'eslint', severity: 'high', title: ruleId, evidence: [{ ruleId }] }) as never;

  it('penalises repeats of one rule less than distinct rules, and never floors early', () => {
    expect(healthScore([])).toBe(100);
    const repeated = healthScore(Array.from({ length: 10 }, () => issue('a')));
    const distinct = healthScore(Array.from({ length: 10 }, (_, i) => issue(`r${i}`)));
    expect(repeated).toBeGreaterThan(distinct);
    expect(distinct).toBeGreaterThan(0);
  });
});
