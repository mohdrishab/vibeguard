/**
 * Mistakes that are common in quickly assembled web apps: server secrets
 * given a browser-visible name, Supabase tables or policies that let anyone
 * write, webhooks that trust whoever calls them and redirects to wherever the
 * query string says. `.env` files are never read.
 */
import ts from 'typescript';

import type { Issue, ProjectInfo, Severity } from '@closed-door/core';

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

const POLICY_STATEMENT = new RegExp(
  [
    String.raw`create\s+policy\s+("[^"]+"|\w+)\s+on\s+${NAME}([^;]*)`,
    String.raw`drop\s+policy\s+(?:if\s+exists\s+)?("[^"]+"|\w+)\s+on\s+${NAME}`,
  ].join('|'),
  'giu',
);

/** Server route handlers, the only places a webhook is received. */
const WEBHOOK_ROUTE = /(^|\/)(?:app|pages|api|functions)\/.*webhooks?/iu;
/** Any sign the caller is checked: a signature library or a shared secret. */
const CALLER_CHECK =
  /constructEvent|verify|signature|hmac|timingSafeEqual|svix|authorization|secret/iu;

/** Where a value the visitor controls comes from. */
const FROM_REQUEST = /searchParams|\.query\b/u;

/** `public.Users` and `"users"` name the same thing; other schemas are not exposed. */
function publicTable(raw: string): string | undefined {
  const parts = raw.replaceAll('"', '').toLowerCase().split('.');
  return parts.length === 1 ? parts[0] : parts[0] === 'public' ? parts[1] : undefined;
}

/** Blanks comments but keeps newlines, so line numbers stay correct. */
const withoutComments = (sql: string): string =>
  sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//gu, (comment) => comment.replace(/[^\n]/gu, ' '));

const lineAt = (text: string, index: number): number => text.slice(0, index).split('\n').length;

/** The finding fields that differ between these checks. */
function finding(
  rule: string,
  severity: Severity,
  file: string,
  line: number,
  text: { title: string; description: string; recommendation: string },
): Issue {
  return buildIssue({
    ...text,
    category: 'security',
    severity,
    confidence: 'suspected',
    file,
    startLine: line,
    endLine: line,
    fixability: 'manual-only',
    source: ID,
    evidence: makeEvidence(rule, undefined, { kind: rule }),
  });
}

/**
 * Redirect calls whose target is a request value used as is. A value that the
 * file tests with `startsWith` or `includes` is taken to be validated.
 */
function openRedirects(file: string, content: string): number[] {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  const tainted = new Set<string>();
  const lines: number[] = [];

  const isTainted = (node: ts.Expression): boolean => {
    if (ts.isIdentifier(node)) {
      return tainted.has(node.text);
    }
    if (ts.isAsExpression(node) || ts.isNonNullExpression(node)) {
      return isTainted(node.expression);
    }
    if (ts.isBinaryExpression(node)) {
      return isTainted(node.left);
    }
    // `new URL(next, base)` still leaves the site when `next` is absolute.
    if (ts.isNewExpression(node)) {
      const first = node.arguments?.[0];
      return first !== undefined && isTainted(first);
    }
    return ts.isCallExpression(node) && /searchParams\.get$/u.test(node.expression.getText());
  };

  const validated = (name: string): boolean =>
    new RegExp(String.raw`\b${name}\??\.startsWith\(|\.(?:includes|has)\(\s*${name}\b`, 'u').test(
      content,
    );

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      if (FROM_REQUEST.test(node.initializer.getText())) {
        const names = ts.isIdentifier(node.name)
          ? [node.name]
          : node.name.elements.flatMap((element) =>
              ts.isBindingElement(element) && ts.isIdentifier(element.name) ? [element.name] : [],
            );
        for (const name of names) {
          if (!validated(name.text)) {
            tainted.add(name.text);
          }
        }
      }
    }
    let target: ts.Expression | undefined;
    if (
      ts.isCallExpression(node) &&
      /(^|\.)redirect$|(^|\.)location\.(?:assign|replace)$/u.test(node.expression.getText())
    ) {
      target = node.arguments[0];
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      /(^|\.)location(?:\.href)?$/u.test(node.left.getText())
    ) {
      target = node.right;
    }
    if (target !== undefined && isTainted(target)) {
      lines.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lines;
}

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
      ...(await this.openPolicies(project, context)),
      ...(await this.requestHandling(project, context)),
    ];
  }

  private async openPolicies(project: ProjectInfo, context?: AnalyzerContext): Promise<Issue[]> {
    const policies = new Map<string, { file: string; line: number; table: string; all: boolean }>();
    for (const file of project.files.filter((entry) => SUPABASE_SQL.test(entry)).sort()) {
      const sql = withoutComments(
        (await readProjectSource(project.root, file, context?.files)) ?? '',
      );
      for (const match of sql.matchAll(POLICY_STATEMENT)) {
        const [, created, createdOn, body = '', dropped, droppedOn] = match;
        const table = publicTable(createdOn ?? droppedOn ?? '');
        if (table === undefined) {
          continue;
        }
        const key = `${table}.${created ?? dropped ?? ''}`;
        // Reading everything is often intended; writing everything rarely is.
        const command = /\bfor\s+(\w+)/iu.exec(body)?.[1]?.toLowerCase() ?? 'all';
        const open =
          created !== undefined &&
          command !== 'select' &&
          /\b(?:using|with\s+check)\s*\(\s*true\s*\)/iu.test(body) &&
          !/\bto\s+service_role\b/iu.test(body);
        if (open) {
          policies.set(key, {
            file,
            line: lineAt(sql, match.index),
            table,
            all: command !== 'insert',
          });
        } else {
          policies.delete(key);
        }
      }
    }
    return [...policies.values()].map((policy) =>
      // Open inserts are sometimes a public form, so they rank lower.
      finding('permissive-policy', policy.all ? 'high' : 'medium', policy.file, policy.line, {
        title: `Policy on "${policy.table}" lets anyone write`,
        description:
          'The policy condition is simply true, so it restricts nothing about who may change rows.',
        recommendation: 'Limit it to the row owner, for example "using (auth.uid() = user_id)".',
      }),
    );
  }

  private async requestHandling(project: ProjectInfo, context?: AnalyzerContext): Promise<Issue[]> {
    const issues: Issue[] = [];
    for (const file of lintableFiles(project.files)) {
      if (TEST_PATH.test(file)) {
        continue;
      }
      const content = (await readProjectSource(project.root, file, context?.files)) ?? '';
      const body = /\.(?:json|text|formData|arrayBuffer)\(\)|req\.body/u.exec(content);
      if (WEBHOOK_ROUTE.test(file) && body !== null && !CALLER_CHECK.test(content)) {
        issues.push(
          finding('unverified-webhook', 'high', file, lineAt(content, body.index), {
            title: 'Webhook does not verify who sent it',
            description:
              'The handler acts on the request body without checking a signature or secret, so anyone who finds the address can fake events.',
            recommendation:
              'Verify the provider signature over the raw body before doing anything with it.',
          }),
        );
      }
      if (FROM_REQUEST.test(content)) {
        for (const line of openRedirects(file, content)) {
          issues.push(
            finding('open-redirect', 'high', file, line, {
              title: 'Redirect target comes from the request',
              description:
                'A link to this site can send visitors to any address, which helps phishing.',
              recommendation:
                'Allow only known paths, for example those starting with a single "/".',
            }),
          );
        }
      }
    }
    return issues;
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
