import { analyzeProjectDetailed } from '@closed-door/core';
import { createTestProject } from '@closed-door/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { AppSafetyAnalyzer } from './app-safety.js';

const disposables: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(disposables.splice(0).map((dispose) => dispose()));
});

async function scan(files: Record<string, string>) {
  const created = await createTestProject({
    'package.json': JSON.stringify({ name: 'safety', version: '1.0.0' }),
    ...files,
  });
  disposables.push(created.dispose);
  const { project } = await analyzeProjectDetailed(created.root, {});
  return new AppSafetyAnalyzer().analyze(project);
}

describe('AppSafetyAnalyzer', () => {
  it('flags secrets with a public prefix, once per file', async () => {
    const issues = await scan({
      'src/a.js': [
        'export const key = process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY;',
        'export const again = process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY;',
        'export const PUBLIC_SECRET = 1;',
        'export const ok = [process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, process.env.API_SECRET];',
      ].join('\n'),
    });

    expect(issues.map((issue) => [issue.severity, issue.location.startLine])).toEqual([
      ['critical', 1],
    ]);
  });

  it('reports only public tables that end up without row level security', async () => {
    const issues = await scan({
      'supabase/migrations/001.sql': [
        '-- create table commented (id int);',
        'create table users (id int);',
        'CREATE TABLE IF NOT EXISTS public."Orders" (id int);',
        'create table private.audit (id int);',
        'create table temp_import (id int);',
      ].join('\n'),
      'supabase/migrations/002.sql':
        'alter table public.orders enable row level security;\ndrop table temp_import;\n',
      'db/other.sql': 'create table elsewhere (id int);\n',
    });

    expect(issues.map((issue) => issue.title)).toEqual(['Table "users" has no row level security']);
  });

  it('reports policies that let anyone write, but not public reads', async () => {
    const issues = await scan({
      'supabase/migrations/001.sql': [
        'create policy a on posts for select using (true);',
        'create policy "b" on public.posts for update using (true);',
        'create policy c on leads for insert with check (true);',
        'create policy d on jobs for all to service_role using (true);',
        'create policy e on notes for delete using (auth.uid() = owner);',
        'create policy f on tmp for delete using (true);',
        'drop policy f on tmp;',
      ].join('\n'),
    });

    expect(issues.map((issue) => [issue.location.startLine, issue.severity])).toEqual([
      [2, 'high'],
      [3, 'medium'],
    ]);
  });

  it('flags a webhook that checks nothing', async () => {
    const handler = (check: string) =>
      `export async function POST(req) {\n  ${check}\n  return req.json();\n}\n`;
    const issues = await scan({
      'app/api/webhook/route.js': handler(''),
      'app/api/stripe-webhook/route.js': handler('stripe.webhooks.constructEvent(1, 2, 3);'),
      'src/webhook-settings.js': handler(''),
    });

    expect(issues.map((issue) => issue.location.file)).toEqual(['app/api/webhook/route.js']);
  });

  it('flags redirects to an unchecked request value only', async () => {
    const issues = await scan({
      'a.js': 'const { next } = await searchParams;\nif (next) redirect(next);\n',
      'b.js': "location.href = searchParams.get('to') ?? '/';\n",
      'c.js':
        "const next = searchParams.get('next');\nif (next?.startsWith('/')) redirect(next);\n",
      'd.js': 'const id = searchParams.get("id");\nredirect("/users/" + id);\n',
    });

    expect(issues.map((issue) => issue.location.file)).toEqual(['a.js', 'b.js']);
  });
});
