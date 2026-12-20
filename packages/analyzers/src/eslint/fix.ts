import { readFile } from 'node:fs/promises';

import { ESLint } from 'eslint';
import { isTypeScriptFile } from '@closed-door/core';
import type { ProjectInfo } from '@closed-door/core';

import { buildOverrideConfig } from './config.js';

export interface FileFix {
  /** Path relative to the project root, POSIX-style. */
  readonly file: string;
  readonly absolutePath: string;
  readonly before: string;
  readonly after: string;
}

/**
 * Computes ESLint's own safe auto-fixes without writing anything. Callers
 * decide whether to show a diff or write `after` to `absolutePath`.
 */
export async function computeFixes(project: ProjectInfo): Promise<readonly FileFix[]> {
  const files = project.files.filter((file) => /\.(c|m)?(j|t)sx?$/.test(file));
  if (files.length === 0) {
    return [];
  }
  const eslint = new ESLint({
    cwd: project.root,
    overrideConfigFile: true,
    overrideConfig: buildOverrideConfig(
      project.files.some(isTypeScriptFile),
      project.frameworks.includes('React'),
    ),
    fix: true,
  });
  const results = await eslint.lintFiles([...files]);
  const fixes: FileFix[] = [];
  for (const result of results) {
    if (result.output === undefined) {
      continue;
    }
    const before = await readFile(result.filePath, 'utf8');
    const rel = result.filePath.slice(project.root.length + 1).replace(/\\/g, '/');
    fixes.push({ file: rel, absolutePath: result.filePath, before, after: result.output });
  }
  return fixes;
}
