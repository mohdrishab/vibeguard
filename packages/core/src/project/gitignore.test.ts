import { execFileSync } from 'node:child_process';

import { createTestProject } from '@closed-door/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { indexFiles } from './files.js';

const disposables: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(disposables.splice(0).map((dispose) => dispose()));
});

describe('indexFiles and .gitignore', () => {
  it('skips ignored folders and files, and still names sensitive ones', async () => {
    const project = await createTestProject({
      '.gitignore': 'generated/\n*.gen.js\n.env\n',
      'generated/bundle.js': 'x',
      'src/a.gen.js': 'x',
      'src/a.js': 'x',
      '.env': 'x',
    });
    disposables.push(project.dispose);
    execFileSync('git', ['init', '-q'], { cwd: project.root });

    const { files, excludedSensitiveFiles } = await indexFiles({ root: project.root });

    expect(files).toEqual(['.gitignore', 'src/a.js']);
    expect(excludedSensitiveFiles).toEqual(['.env']);
  });
});
