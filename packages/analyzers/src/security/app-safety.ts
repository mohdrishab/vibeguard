/**
 * Mistakes that are common in quickly assembled web apps: server secrets
 * given a browser-visible name, and Supabase tables left open because row
 * level security was never enabled. `.env` files are never read, so only
 * names used in source and tables declared in SQL are checked.
 */
import type { Issue, ProjectInfo } from '@closed-door/core';

import type { Analyzer, AnalyzerContext } from '../analyzer.js';
import { buildIssue, lintableFiles, makeEvidence, readProjectSource } from '../issues.js';

import { TEST_PATH } from './secret-scanner.js';

const ID = 'app-safety';

/**
 * Prefixes that make a bundler inline the variable into client code. Only
 * reads from the environment count, so a constant with such a name does not.
 */
const PUBLIC_SECRET =
  /(?<=(?:process\.env|import\.meta\.env)(?:\.|\[['"]))(?:NEXT_PUBLIC|VITE|REACT_APP|EXPO_PUBLIC|PUBLIC)_[A-Z0-9_]*(?:SERVICE_ROLE|SECRET|PRIVATE_KEY|PASSWORD)[A-Z0-9_]*/gu;

const SUPABASE_SQL = /(^|\/)supabase\/.*\.sql$/u;

const NAME = String.raw`((?:"?\w+"?\.)?"?\w+"?)`;
const TABLE_STATEMENT = new RegExp(
  [
    String.raw`create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?${NAME}`,
    String.raw`alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${NAME}\s+(enable|disable)\s+row\s+level\s+security`,
    String.raw`drop\s+table\s+(?:if\s+exists\s+)?${NAME}`,
  ].join('|'),
  'giu',
);

/** `public.Users` and `"users"` name the same thing; other schemas are not exposed. */
function publicTable(raw: string): string | undefined {
  const parts = raw.replaceAll('"', '').toLowerCase().split('.');
  return parts.length === 1 ? parts[0] : parts[0] === 'public' ? parts[1] : undefined;
}

/** Blanks comments but keeps newlines, so line numbers stay correct. */
const withoutComments = (sql: string): string =>
  sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//gu, (comment) => comment.replace(/[^\n]/gu, ' '));

const lineAt = (text: string, index: number): number => text.slice(0, index).split('\n').length;

export class AppSafetyAnalyzer implements Analyzer {
  public readonly id = ID;
  public readonly name = 'App Safety Analyzer';

  public applicability(
    project: ProjectInfo,
  ): { kind: 'applicable' } | { kind: 'not-applicable'; reason: string } {
    return lintableFiles(project.files).length > 0 ||
      project.files.some((file) => SUPABASE_SQL.test(file))
      ? { kind: 'applicable' }
      : { kind: 'not-applicable', reason: 'No source or Supabase SQL files are in scope.' };
  }

  public async analyze(project: ProjectInfo, context?: AnalyzerContext): Promise<readonly Issue[]> {
    return [
      ...(await this.publicSecrets(project, context)),
      ...(await this.openTables(project, context)),
    ];
  }

  private async publicSecrets(project: ProjectInfo, context?: AnalyzerContext): Promise<Issue[]> {
    const issues: Issue[] = [];
    for (const file of lintableFiles(project.files)) {
      const content = await readProjectSource(project.root, file, context?.files);
      const seen = new Set<string>();
      for (const match of content?.matchAll(PUBLIC_SECRET) ?? []) {
        const [name] = match;
        if (seen.has(name)) {
          continue;
        }
        seen.add(name);
        const line = lineAt(content ?? '', match.index);
        issues.push(
          buildIssue({
            category: 'security',
            severity: TEST_PATH.test(file) ? 'low' : 'critical',
            confidence: 'suspected',
            title: `Secret exposed to the browser: ${name}`,
            description:
              'The public prefix makes the bundler copy this value into client code, where anyone can read it.',
            file,
            startLine: line,
            endLine: line,
            recommendation:
              'Rename it without the public prefix, use it only in server code, and rotate the value if it has been deployed.',
            fixability: 'manual-only',
            source: ID,
            evidence: makeEvidence('public-secret-env', name, { variable: name }),
          }),
        );
      }
    }
    return issues;
  }

  private async openTables(project: ProjectInfo, context?: AnalyzerContext): Promise<Issue[]> {
    // Migration file names sort in the order they are applied.
    const tables = new Map<string, { file: string; line: number; secured: boolean }>();
    for (const file of project.files.filter((entry) => SUPABASE_SQL.test(entry)).sort()) {
      const raw = await readProjectSource(project.root, file, context?.files);
      const sql = withoutComments(raw ?? '');
      for (const match of sql.matchAll(TABLE_STATEMENT)) {
        const [, created, altered, toggle, dropped] = match;
        const table = publicTable(created ?? altered ?? dropped ?? '');
        if (table === undefined) {
          continue;
        }
        const known = tables.get(table);
        if (created !== undefined) {
          tables.set(table, {
            file,
            line: lineAt(sql, match.index),
            secured: known?.secured ?? false,
          });
        } else if (dropped !== undefined) {
          tables.delete(table);
        } else if (known !== undefined) {
          known.secured = toggle?.toLowerCase() === 'enable';
        }
      }
    }

    return [...tables]
      .filter(([, table]) => !table.secured)
      .map(([name, table]) =>
        buildIssue({
          category: 'security',
          severity: 'high',
          confidence: 'suspected',
          title: `Table "${name}" has no row level security`,
          description:
            'Supabase serves public tables over its API, so without row level security the public key can read and change every row.',
          file: table.file,
          startLine: table.line,
          endLine: table.line,
          recommendation: `Add "alter table ${name} enable row level security;" and write policies for who may access it.`,
          fixability: 'manual-only',
          source: ID,
          evidence: makeEvidence('table-without-rls', undefined, { table: name }),
        }),
      );
  }
}
