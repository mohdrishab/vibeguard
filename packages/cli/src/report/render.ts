import type { Issue } from '@closed-door/core';

/** Report formats the scan command can write. */
export type ReportFormat = 'html' | 'markdown' | 'json';

export interface ReportMeta {
  readonly projectName: string;
  readonly generatedAt: string;
  readonly analyzersRun: readonly {
    readonly name: string;
    readonly status: string;
    readonly issues: number;
  }[];
}

const FORMATS: readonly ReportFormat[] = ['html', 'markdown', 'json'];

/** @throws {Error} When the value is not a supported report format. */
export function parseReportFormat(value: string): ReportFormat {
  const found = FORMATS.find((format) => format === value);
  if (found === undefined) {
    throw new Error(`[INVALID_OPTION] --report must be one of: ${FORMATS.join(', ')}`);
  }
  return found;
}

const SEVERITY_PENALTY: Readonly<Record<string, number>> = {
  critical: 20,
  high: 10,
  medium: 4,
  low: 1,
};

/**
 * Score from 0 to 100. Each rule is penalised once at its worst severity, and
 * repeats add less each time (log2), so one noisy rule cannot dominate. The
 * exponential curve keeps large projects comparable instead of all reading 0.
 */
export function healthScore(issues: readonly Issue[]): number {
  const rules = new Map<string, { weight: number; count: number }>();
  for (const issue of issues) {
    const key = `${issue.source}:${String(issue.evidence[0]?.ruleId ?? issue.title)}`;
    const rule = rules.get(key) ?? { weight: 0, count: 0 };
    rule.weight = Math.max(rule.weight, SEVERITY_PENALTY[issue.severity] ?? 0);
    rule.count += 1;
    rules.set(key, rule);
  }
  let penalty = 0;
  for (const { weight, count } of rules.values()) {
    penalty += weight * (1 + Math.log2(count));
  }
  return Math.round(100 * Math.exp(-penalty / 100));
}

function locationOf(issue: Issue): string {
  return `${issue.location.file}:${issue.location.startLine}`;
}

export function renderMarkdown(issues: readonly Issue[], meta: ReportMeta): string {
  const lines: string[] = [
    `# VibeGuard report: ${meta.projectName}`,
    '',
    `Generated ${meta.generatedAt}. Health score: **${healthScore(issues)}/100**. Findings: ${issues.length}.`,
    '',
    '## Analyzers',
    '',
    ...meta.analyzersRun.map((run) => `- ${run.name}: ${run.status}, ${run.issues} finding(s)`),
    '',
    '## Findings',
    '',
  ];
  if (issues.length === 0) {
    lines.push('No findings.');
  }
  for (const issue of issues) {
    lines.push(
      `### [${issue.severity}] ${issue.title}`,
      '',
      `- Location: \`${locationOf(issue)}\``,
      `- Source: ${issue.source}`,
      `- Confidence: ${issue.confidence}`,
      '',
      issue.description,
      '',
      `**Fix:** ${issue.recommendation}`,
      '',
    );
  }
  return lines.join('\n');
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

const HTML_STYLE = `
body { font-family: system-ui, sans-serif; max-width: 860px; margin: 2rem auto; padding: 0 1rem; color: #1b1f24; }
h1 { margin-bottom: 0.25rem; }
.score { font-size: 2.5rem; font-weight: 700; }
.finding { border: 1px solid #d0d7de; border-radius: 8px; padding: 1rem; margin: 1rem 0; }
.sev { text-transform: uppercase; font-size: 0.75rem; font-weight: 700; padding: 2px 8px; border-radius: 4px; background: #eaeef2; }
.sev-critical .sev, .sev-high .sev { background: #ffd8d3; color: #820000; }
.sev-medium .sev { background: #fff1c2; color: #6b4e00; }
.sev-low .sev { background: #ddf4ff; color: #0a3069; }
.loc { color: #57606a; font-size: 0.9rem; }
pre { background: #f6f8fa; padding: 0.75rem; overflow-x: auto; border-radius: 6px; }
`;

export function renderHtml(issues: readonly Issue[], meta: ReportMeta): string {
  const findings = issues
    .map((issue) => {
      const snippet = issue.evidence[0]?.snippet;
      return [
        `<article class="finding sev-${escapeHtml(issue.severity)}">`,
        `<span class="sev">${escapeHtml(issue.severity)}</span>`,
        `<h3>${escapeHtml(issue.title)}</h3>`,
        `<p class="loc"><code>${escapeHtml(locationOf(issue))}</code> · ${escapeHtml(issue.source)} · ${escapeHtml(issue.confidence)}</p>`,
        `<p>${escapeHtml(issue.description)}</p>`,
        `<p><strong>Fix:</strong> ${escapeHtml(issue.recommendation)}</p>`,
        snippet === undefined ? '' : `<pre>${escapeHtml(snippet)}</pre>`,
        '</article>',
      ].join('');
    })
    .join('\n');
  const analyzers = meta.analyzersRun
    .map(
      (run) =>
        `<li>${escapeHtml(run.name)}: ${escapeHtml(run.status)}, ${run.issues} finding(s)</li>`,
    )
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>VibeGuard report: ${escapeHtml(meta.projectName)}</title>
<style>${HTML_STYLE}</style>
</head>
<body>
<h1>${escapeHtml(meta.projectName)}</h1>
<p>Generated ${escapeHtml(meta.generatedAt)}</p>
<div class="score">${healthScore(issues)}/100</div>
<p>${issues.length} finding(s)</p>
<h2>Analyzers</h2>
<ul>${analyzers}</ul>
<h2>Findings</h2>
${issues.length === 0 ? '<p>No findings.</p>' : findings}
</body>
</html>
`;
}

/** One copy-paste fix prompt per finding, for Claude, ChatGPT or any other AI tool. */
export function renderPrompts(issues: readonly Issue[]): string {
  if (issues.length === 0) {
    return 'No findings, so there are no prompts to generate.';
  }
  return issues
    .map((issue, index) => {
      const snippet = issue.evidence[0]?.snippet;
      return [
        `--- Prompt ${index + 1} of ${issues.length}: ${issue.title} ---`,
        `Project file: ${locationOf(issue)} (lines ${issue.location.startLine}-${issue.location.endLine})`,
        `Problem: ${issue.description}`,
        `Recommended fix: ${issue.recommendation}`,
        ...(snippet === undefined ? [] : ['Code:', snippet]),
        'Make the smallest change that fixes this problem. Do not change unrelated code, and explain the change in one or two sentences.',
      ].join('\n');
    })
    .join('\n\n');
}

export interface PromptContext {
  readonly projectName: string;
  readonly languages: readonly string[];
  readonly frameworks: readonly string[];
  readonly packageManager: string;
  readonly scripts: Readonly<Record<string, string>>;
}

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low'];

/**
 * One detailed prompt covering every finding, for pasting into an AI coding
 * assistant. Uses only redacted snippets, so no secret values are included.
 */
export function renderMasterPrompt(issues: readonly Issue[], ctx: PromptContext): string {
  if (issues.length === 0) {
    return 'VibeGuard found no problems, so there is nothing to fix.';
  }
  const stack = [...ctx.languages, ...ctx.frameworks].join(', ') || 'JavaScript/TypeScript';
  const checks = ['test', 'lint', 'build', 'typecheck']
    .filter((name) => ctx.scripts[name] !== undefined)
    .map((name) => `${ctx.packageManager} run ${name}`);
  const sorted = [...issues].sort(
    (a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity),
  );

  const sections = sorted.map((issue, index) => {
    const snippet = issue.evidence[0]?.snippet;
    const ruleId = issue.evidence[0]?.ruleId ?? issue.source;
    return [
      `### ${index + 1}. [${issue.severity.toUpperCase()}] ${issue.title}`,
      `- File: \`${locationOf(issue)}\` (lines ${issue.location.startLine}-${issue.location.endLine})`,
      `- Category: ${issue.category} | Rule: ${ruleId} | Confidence: ${issue.confidence}`,
      `- What is wrong: ${issue.description}`,
      `- Required fix: ${issue.recommendation}`,
      ...(snippet === undefined ? [] : ['- Current code:', '```', snippet, '```']),
      issue.category === 'security'
        ? '- Security note: never put real secret values in code. Read them from environment variables. If this is a real credential, it must also be rotated outside the code.'
        : '',
      issue.confidence === 'suspected'
        ? '- This finding is heuristic. First confirm it is a real problem; if it is a false positive, leave the code unchanged and say why.'
        : '',
      '',
    ]
      .filter((line, i, all) => line !== '' || all[i - 1] !== '')
      .join('\n');
  });

  return [
    `# Task: fix ${issues.length} problem(s) found by VibeGuard in "${ctx.projectName}"`,
    '',
    `Project stack: ${stack}. Package manager: ${ctx.packageManager}.`,
    '',
    '## Before changing anything',
    'Run `vibeguard verify . --baseline` once.',
    '',
    '## Rules',
    '1. Fix the problems in the order listed (most severe first).',
    '2. Make the smallest change that fixes each one. Do not refactor, rename, reformat, or touch unrelated code.',
    '3. Do not add new dependencies unless a fix cannot be done without one, and say so if you do.',
    '4. Never print, log, or commit real secrets.',
    '5. If a finding is a false positive or you are unsure, do not guess: explain and ask me.',
    '',
    '## Problems',
    '',
    ...sections,
    '## When you are done',
    checks.length > 0
      ? `Run these and make sure they pass: ${checks.map((c) => `\`${c}\``).join(', ')}.`
      : "Run the project's own tests and build, if it has any, and make sure they pass.",
    'Then reply with a short list: for each numbered problem, the file changed and one sentence on what you did, or why you left it.',
    'Finally, run `vibeguard verify .` and fix whatever it rejects. Do not silence warnings, skip tests or change configuration to make it pass.',
    '',
  ].join('\n');
}
