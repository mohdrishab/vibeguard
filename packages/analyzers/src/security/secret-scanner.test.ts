import { afterEach, describe, expect, it } from 'vitest';

import { createTestProject, minimalPackageJson, packageJsonText } from '@closed-door/testing';
import { SecretScanner } from './secret-scanner.js';

const disposables: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(disposables.splice(0).map((dispose) => dispose()));
});

async function fixtureProject(files: Record<string, string>): Promise<string> {
  const project = await createTestProject(files);
  disposables.push(project.dispose);
  return project.root;
}

describe('SecretScanner', () => {
  it('reports hardcoded AWS access key as critical', async () => {
    const root = await fixtureProject({
      'package.json': packageJsonText(minimalPackageJson()),
      'src/config.ts': "export const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';\n",
    });
    const scanner = new SecretScanner();
    const issues = await scanner.analyze({
      root,
      name: 'test',
      languages: ['typescript'],
      frameworks: [],
      packageManager: 'npm',
      dependencies: [],
      scripts: {},
      files: ['package.json', 'src/config.ts'],
      entryPoints: [],
      configFiles: [],
    });

    expect(issues).toHaveLength(1);
    expect(issues[0].category).toBe('security');
    expect(issues[0].severity).toBe('critical');
    expect(issues[0].title).toBe('Hardcoded aws-access-key-id');
    expect(issues[0].location.file).toBe('src/config.ts');
    expect(issues[0].source).toBe('secret-scanner');
    expect(issues[0].status).toBe('open');
    expect(issues[0].confidence).toBe('suspected');
    // Evidence must never leak the secret value.
    expect(issues[0].evidence[0]?.snippet).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(issues[0].evidence[0]?.snippet).toContain('[REDACTED]');
  });

  it('reports hardcoded GitHub token as critical', async () => {
    const root = await fixtureProject({
      'package.json': packageJsonText(minimalPackageJson()),
      'src/auth.ts': "const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';\n",
    });
    const scanner = new SecretScanner();
    const issues = await scanner.analyze({
      root,
      name: 'test',
      languages: ['typescript'],
      frameworks: [],
      packageManager: 'npm',
      dependencies: [],
      scripts: {},
      files: ['package.json', 'src/auth.ts'],
      entryPoints: [],
      configFiles: [],
    });

    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('critical');
    expect(issues[0].confidence).toBe('suspected');
    expect(issues[0].title).toBe('Hardcoded github-token');
    expect(issues[0].evidence[0]?.snippet).not.toContain('ghp_');
    expect(issues[0].evidence[0]?.snippet).toContain('[REDACTED]');
  });

  it('reports hardcoded OpenAI API key as critical', async () => {
    const root = await fixtureProject({
      'package.json': packageJsonText(minimalPackageJson()),
      'src/ai.ts': "const key = 'sk-abc123def456ghi789jkl012mno345pqr678stu';\n",
    });
    const scanner = new SecretScanner();
    const issues = await scanner.analyze({
      root,
      name: 'test',
      languages: ['typescript'],
      frameworks: [],
      packageManager: 'npm',
      dependencies: [],
      scripts: {},
      files: ['package.json', 'src/ai.ts'],
      entryPoints: [],
      configFiles: [],
    });

    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('critical');
    expect(issues[0].title).toBe('Hardcoded openai-api-key');
    expect(issues[0].evidence[0]?.snippet).not.toContain('sk-');
  });

  it('reports generic API key assignment as high', async () => {
    const root = await fixtureProject({
      'package.json': packageJsonText(minimalPackageJson()),
      'src/config.ts': "export const API_KEY = 'a1b2c3d4e5f6g7h8i9j0';\n",
    });
    const scanner = new SecretScanner();
    const issues = await scanner.analyze({
      root,
      name: 'test',
      languages: ['typescript'],
      frameworks: [],
      packageManager: 'npm',
      dependencies: [],
      scripts: {},
      files: ['package.json', 'src/config.ts'],
      entryPoints: [],
      configFiles: [],
    });

    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('high');
    expect(issues[0].title).toBe('Hardcoded generic-api-key');
  });

  it('reports connection string with embedded credentials as critical', async () => {
    const root = await fixtureProject({
      'package.json': packageJsonText(minimalPackageJson()),
      'src/db.ts': "export const url = 'mongodb://user:pass@cluster.example.com/db';\n",
    });
    const scanner = new SecretScanner();
    const issues = await scanner.analyze({
      root,
      name: 'test',
      languages: ['typescript'],
      frameworks: [],
      packageManager: 'npm',
      dependencies: [],
      scripts: {},
      files: ['package.json', 'src/db.ts'],
      entryPoints: [],
      configFiles: [],
    });

    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('critical');
    expect(issues[0].title).toBe('Hardcoded connection-string-with-credentials');
    expect(issues[0].evidence[0]?.snippet).not.toContain('user:pass');
    expect(issues[0].evidence[0]?.snippet).toContain('[REDACTED]');
  });

  it('redacts every secret-like value from evidence on a line with multiple matches', async () => {
    const root = await fixtureProject({
      'package.json': packageJsonText(minimalPackageJson()),
      'src/config.ts':
        "const config = { aws: 'AKIAIOSFODNN7EXAMPLE', apiKey: 'a1b2c3d4e5f6g7h8i9j0' };\\n",
    });
    const scanner = new SecretScanner();
    const issues = await scanner.analyze({
      root,
      name: 'test',
      languages: ['typescript'],
      frameworks: [],
      packageManager: 'npm',
      dependencies: [],
      scripts: {},
      files: ['package.json', 'src/config.ts'],
      entryPoints: [],
      configFiles: [],
    });

    expect(issues).toHaveLength(2);
    for (const issue of issues) {
      expect(issue.evidence[0]?.snippet).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(issue.evidence[0]?.snippet).not.toContain('a1b2c3d4e5f6g7h8i9j0');
    }
  });

  it('returns no issues for clean code without secrets', async () => {
    const root = await fixtureProject({
      'package.json': packageJsonText(minimalPackageJson()),
      'src/index.ts':
        "export const name = 'hello';\nexport function add(a: number, b: number) { return a + b; }\n",
    });
    const scanner = new SecretScanner();
    const issues = await scanner.analyze({
      root,
      name: 'test',
      languages: ['typescript'],
      frameworks: [],
      packageManager: 'npm',
      dependencies: [],
      scripts: {},
      files: ['package.json', 'src/index.ts'],
      entryPoints: [],
      configFiles: [],
    });

    expect(issues).toHaveLength(0);
  });

  it('is not applicable when there are no source files', async () => {
    const root = await fixtureProject({
      'package.json': packageJsonText(minimalPackageJson()),
    });
    const scanner = new SecretScanner();
    const applicability = scanner.applicability({
      root,
      name: 'test',
      languages: [],
      frameworks: [],
      packageManager: 'npm',
      dependencies: [],
      scripts: {},
      files: ['package.json'],
      entryPoints: [],
      configFiles: [],
    });

    expect(applicability.kind).toBe('not-applicable');
  });

  it('rates a match in a test file as low', async () => {
    const root = await fixtureProject({
      'src/auth.test.ts': "export const KEY = 'AKIAIOSFODNN7EXAMPLE';\n",
    });
    const issues = await new SecretScanner().analyze({
      root,
      name: 'test',
      languages: ['typescript'],
      frameworks: [],
      packageManager: 'npm',
      dependencies: [],
      scripts: {},
      files: ['src/auth.test.ts'],
      entryPoints: [],
      configFiles: [],
    });

    expect(issues.map((issue) => issue.severity)).toEqual(['low']);
  });

  it('reports a live Stripe key and redacts it', async () => {
    // Assembled here so that no key-shaped text is committed.
    const key = ['sk', 'live', 'a1B2c3D4e5F6g7H8i9J0'].join('_');
    const root = await fixtureProject({ 'src/pay.ts': `export const K = '${key}';\n` });
    const issues = await new SecretScanner().analyze({
      root,
      name: 'test',
      languages: ['typescript'],
      frameworks: [],
      packageManager: 'npm',
      dependencies: [],
      scripts: {},
      files: ['src/pay.ts'],
      entryPoints: [],
      configFiles: [],
    });

    expect(issues.map((issue) => issue.title)).toEqual(['Hardcoded stripe-live-key']);
    expect(issues[0]?.evidence[0]?.snippet).not.toContain(key);
  });
});
