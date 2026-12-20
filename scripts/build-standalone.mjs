import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

/**
 * Produce a single-file CLI entry point for distribution.
 *
 * The monorepo packages are source-aliased and bundled into `dist/index.js`;
 * only real npm dependencies stay external. That means an installed copy of
 * `@closed-door/cli` needs no sibling `@closed-door/*` packages on the
 * registry — `npm i -g @closed-door/cli` is enough to get a working
 * `vibeguard` command on any project.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliManifest = JSON.parse(readFileSync(path.join(root, 'packages/cli/package.json'), 'utf8'));
const declared = new Set(Object.keys(cliManifest.dependencies ?? {}));

/** Runtime packages installed from npm with the published CLI. */
const external = [
  '@eslint/js',
  'chalk',
  'commander',
  'eslint',
  'eslint-plugin-react-hooks',
  'fast-glob',
  'globals',
  'ora',
  'typescript',
  'typescript-eslint',
  'zod',
];

const undeclaredExternals = external.filter((name) => !declared.has(name));
if (undeclaredExternals.length > 0) {
  throw new Error(
    `Standalone build externalizes packages absent from packages/cli/package.json dependencies: ${undeclaredExternals.join(', ')}`,
  );
}

const result = await build({
  absWorkingDir: root,
  entryPoints: [path.join(root, 'packages/cli/src/index.ts')],
  outfile: path.join(root, 'packages/cli/dist/index.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  alias: {
    '@closed-door/analyzers': path.join(root, 'packages/analyzers/src/index.ts'),
    '@closed-door/core': path.join(root, 'packages/core/src/index.ts'),
  },
  external,
  logLevel: 'info',
  metafile: true,
});

/** Fail the build if a consumer would need a package the manifest does not declare. */
const runtimeImports = new Set();
for (const output of Object.values(result.metafile?.outputs ?? {})) {
  for (const item of output.imports ?? []) {
    if (item.external === true && !item.path.startsWith('node:')) {
      runtimeImports.add(item.path);
    }
  }
}
const missing = [...runtimeImports].filter((name) => !declared.has(name));
if (missing.length > 0) {
  throw new Error(`Standalone bundle imports undeclared packages: ${missing.join(', ')}`);
}
