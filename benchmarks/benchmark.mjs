#!/usr/bin/env node
/**
 * Reproducible, evidence-backed benchmark for VibeGuard.
 *
 * Metrics follow the PRD success section (§15): detection precision,
 * detection coverage, and scan duration. This harness builds a labeled
 * corpus with seeded defects, runs each tool against the same corpus, and
 * writes results to `.ecc/benchmarks/<name>.json`.
 *
 * Usage:
 *   node benchmarks/benchmark.mjs baseline
 *   node benchmarks/benchmark.mjs after
 */
/* global process, console, performance */
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
/** npm/npx are .cmd shims on Windows and cannot be spawned by bare name. */
const bin = (name) => (process.platform === 'win32' ? `${name}.cmd` : name);
const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'packages/cli/dist/index.js');
const OUT_DIR = path.join(ROOT, '.ecc/benchmarks');

/** Seeded defects. `rule` ties a tool finding to a seeded issue. */
const SEEDED = [
  { id: 'aws-key', file: 'src/secrets.js', line: 1, category: 'security' },
  { id: 'github-token', file: 'src/secrets.js', line: 2, category: 'security' },
  { id: 'openai-key', file: 'src/secrets.js', line: 3, category: 'security' },
  { id: 'strict-null', file: 'src/bugs.ts', line: 1, category: 'bug' },
  { id: 'unused-var', file: 'src/bugs.ts', line: 3, category: 'code-quality' },
  { id: 'undefined-var', file: 'src/bugs.ts', line: 4, category: 'bug' },
  { id: 'missing-key', file: 'src/react.tsx', line: 2, category: 'performance' },
  { id: 'inline-prop', file: 'src/react.tsx', line: 3, category: 'performance' },
  { id: 'effect-deps', file: 'src/react.tsx', line: 4, category: 'performance' },
  { id: 'state-mutation', file: 'src/react.tsx', line: 5, category: 'performance' },
  { id: 'blocking-read', file: 'src/blocking.js', line: 2, category: 'performance' },
  { id: 'heavy-import', file: 'src/heavy.js', line: 2, category: 'performance' },
  { id: 'vulnerable-dep', file: 'package.json', line: 1, category: 'security' },
];

const CORPUS = {
  'package.json': JSON.stringify(
    {
      name: 'vibeguard-benchmark-corpus',
      version: '1.0.0',
      private: true,
      scripts: { start: 'node src/blocking.js' },
      dependencies: {
        react: '^18.3.1',
        'react-dom': '^18.3.1',
        express: '^4.21.2',
        lodash: '4.17.20',
      },
    },
    null,
    2,
  ),
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      jsx: 'react-jsx',
      skipLibCheck: true,
    },
  }),
  'src/secrets.js': [
    'const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";',
    'const GH_TOKEN = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";',
    'const OPENAI_KEY = "sk-abcdefghijklmnopqrstuvwxyz1234";',
    'export { AWS_KEY, GH_TOKEN, OPENAI_KEY };',
  ].join('\n'),
  'src/bugs.ts': [
    'export function total(a?: number, b?: number): number { return a + b; }',
    '',
    'const unused = 1;',
    'console.log(undefinedVariable);',
  ].join('\n'),
  'src/react.tsx': [
    'export function List({ items, value, setState, state }: any) {',
    '  return items.map((item) => <div>{item}</div>);',
    '  // <Button onClick={(e) => handle(e)} />',
    '  useEffect(() => { doThing(value); }, []);',
    '  state.count = 1;',
    '}',
  ].join('\n'),
  'src/blocking.js': [
    "import fs from 'node:fs';",
    'const data = fs.readFileSync("data.txt");',
  ].join('\n'),
  'src/heavy.js': ["import logo from './assets/big.png';", 'export default logo;'].join('\n'),
  'src/clean.ts': 'export const add = (a: number, b: number): number => a + b;\n',
};

async function createCorpus() {
  const root = await mkdtemp(path.join(tmpdir(), 'vg-bench-'));
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'assets'), { recursive: true });
  for (const [relative, content] of Object.entries(CORPUS)) {
    await writeFile(path.join(root, relative), content, 'utf8');
  }
  // A lockfile is required for the audit analyzer and npm audit to run.
  await execFileAsync(
    bin('npm'),
    ['install', '--package-lock-only', '--ignore-scripts', '--silent'],
    {
      cwd: root,
      timeout: 120_000,
      shell: process.platform === 'win32',
    },
  );
  return root;
}

function relativeFile(root, filePath) {
  const rel = path.relative(root, filePath).split(path.sep).join('/');
  return rel.replace(/^\.\//u, '');
}

function normalize(findings) {
  return findings.map((f) => ({
    file: f.file,
    line: Number(f.line),
    category: f.category ?? 'bug',
  }));
}

async function runTool(name, root, command, args, parse, cwd = ROOT) {
  const started = performance.now();
  try {
    // npm audit exits 1 by design when it finds vulnerabilities; treat any
    // non-empty stdout as a usable result regardless of exit status.
    const { stdout, stderr } = await new Promise((resolve, reject) => {
      execFile(
        command,
        // cmd.exe needs paths containing spaces quoted explicitly.
        args.map((arg) => (/\s/u.test(arg) ? `"${arg}"` : arg)),
        {
          cwd,
          timeout: 180_000,
          maxBuffer: 32 * 1024 * 1024,
          shell: command.endsWith('.cmd'),
          env: { ...process.env, NO_COLOR: '1', VIBEGUARD_REDUCED_MOTION: '1' },
        },
        (error, stdout, stderr) => {
          if (error !== null && stdout.trim() === '') {
            reject(error);
            return;
          }
          resolve({ stdout, stderr });
        },
      );
    });
    return {
      name,
      durationMs: Math.round(performance.now() - started),
      findings: normalize(parse(stdout, stderr, root)),
      error: undefined,
    };
  } catch (error) {
    return {
      name,
      durationMs: Math.round(performance.now() - started),
      findings: [],
      error: String(error.message ?? error).slice(0, 300),
    };
  }
}

function parseVibeGuard(stdout) {
  const parsed = JSON.parse(stdout);
  return (parsed.findings ?? []).map((f) => ({
    file: f.location.file,
    line: f.location.startLine,
    category: f.category,
  }));
}

function parseEslint(stdout) {
  return JSON.parse(stdout).flatMap((result) =>
    (result.messages ?? []).map((m) => ({
      file: relativeFile(process.env.VG_BENCH_ROOT, result.filePath),
      line: m.line,
      category: 'bug',
    })),
  );
}

function parseTsc(stdout, stderr, root) {
  return `${stdout}\n${stderr}`
    .split(/\r?\n/u)
    .map((line) => /^(.+?)\((\d+),\d+\): (?:error|warning) TS\d+/.exec(line))
    .filter((match) => match !== null)
    .map((match) => ({
      file: relativeFile(root, match[1]),
      line: Number(match[2]),
      category: 'bug',
    }));
}

function parseNpmAudit(stdout) {
  const parsed = JSON.parse(stdout);
  return Object.keys(parsed.vulnerabilities ?? {}).map(() => ({
    file: 'package.json',
    line: 1,
    category: 'security',
  }));
}

function score(findings) {
  const matched = new Set();
  const truePositives = [];
  for (const finding of findings) {
    const index = SEEDED.findIndex(
      (seed) =>
        !matched.has(seed.id) &&
        seed.file === finding.file &&
        Math.abs(seed.line - finding.line) <= 1 &&
        seed.category === finding.category,
    );
    if (index >= 0) {
      matched.add(SEEDED[index].id);
      truePositives.push(SEEDED[index].id);
    }
  }
  const falsePositives = findings.length - truePositives.length;
  const falseNegatives = SEEDED.filter((seed) => !matched.has(seed.id)).map((seed) => seed.id);
  const precision = findings.length === 0 ? 0 : truePositives.length / findings.length;
  const recall = truePositives.length / SEEDED.length;
  return {
    count: findings.length,
    truePositives: truePositives.length,
    falsePositives,
    falseNegatives,
    precision: Number(precision.toFixed(3)),
    recall: Number(recall.toFixed(3)),
    f1: Number(
      (precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall)).toFixed(3),
    ),
  };
}

async function main() {
  const label = process.argv[2] ?? 'results';
  const root = await createCorpus();
  process.env.VG_BENCH_ROOT = root;
  const results = {
    label,
    generatedAt: new Date().toISOString(),
    seeded: SEEDED.length,
    tools: [],
  };

  results.tools.push(
    await runTool('vibeguard', root, 'node', [CLI, 'scan', root, '--json'], parseVibeGuard),
  );
  results.tools.push(
    await runTool(
      'eslint',
      root,
      bin('npx'),
      [
        '--yes',
        'eslint',
        '--config',
        path.join(ROOT, 'benchmarks/eslint.config.mjs'),
        '--format',
        'json',
        'src',
      ],
      parseEslint,
      root,
    ),
  );
  results.tools.push(
    await runTool(
      'typescript',
      root,
      bin('npx'),
      ['--yes', '--package', 'typescript', 'tsc', '-p', 'tsconfig.json'],
      parseTsc,
      root,
    ),
  );
  results.tools.push(
    await runTool('npm-audit', root, bin('npm'), ['audit', '--json'], parseNpmAudit, root),
  );

  for (const tool of results.tools) {
    const scored = score(tool.findings);
    Object.assign(tool, scored);
    tool.falsePositiveSamples = tool.findings
      .filter(
        (finding) =>
          !SEEDED.some(
            (seed) =>
              seed.file === finding.file &&
              Math.abs(seed.line - finding.line) <= 1 &&
              seed.category === finding.category,
          ),
      )
      .slice(0, 20);
    delete tool.findings;
  }

  await mkdir(OUT_DIR, { recursive: true });
  const output = path.join(OUT_DIR, `${label}.json`);
  await writeFile(output, JSON.stringify(results, null, 2), 'utf8');
  await rm(root, { recursive: true, force: true });

  const table = results.tools.map(
    (t) =>
      `| ${t.name} | ${t.durationMs}ms | ${t.count} | ${t.truePositives} | ${t.falsePositives} | ${t.precision} | ${t.recall} | ${t.f1} |`,
  );
  console.log(`Seeded defects: ${SEEDED.length}`);
  console.log('| Tool | Time | Findings | TP | FP | Precision | Recall | F1 |');
  console.log('|---|---:|---:|---:|---:|---:|---:|---:|');
  console.log(table.join('\n'));
  console.log(`\nSaved ${path.relative(ROOT, output)}`);
}

await main();
