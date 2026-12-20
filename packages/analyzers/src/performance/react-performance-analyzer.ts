import ts from 'typescript';

import { isLintableFile } from '@closed-door/core';
import type { Issue, ProjectInfo } from '@closed-door/core';

import type { Analyzer, AnalyzerContext } from '../analyzer.js';
import { buildIssue, lintableFiles, makeEvidence, readProjectSource } from '../issues.js';

const REACT_PERF_ID = 'react-performance';
const REACT_PERF_NAME = 'React Analyzer';

type Kind =
  | 'missing-key-in-list'
  | 'inline-function-prop'
  | 'state-mutation'
  | 'unsafe-html'
  | 'effect-without-cleanup'
  | 'img-without-alt'
  | 'click-without-keyboard';

type Rule = Pick<Issue, 'category' | 'severity' | 'title' | 'description' | 'recommendation'>;

const RULES: Readonly<Record<Kind, Rule>> = Object.freeze({
  'missing-key-in-list': {
    category: 'performance',
    severity: 'high',
    title: 'Missing key in rendered list',
    description:
      'An element returned from .map() or .flatMap() has no key prop, so React cannot track list items across renders.',
    recommendation:
      'Add a unique, stable key to the outermost element returned by the callback, such as a database ID.',
  },
  'inline-function-prop': {
    category: 'performance',
    severity: 'low',
    title: 'Inline function prop in JSX',
    description:
      'An inline function is passed to a component, creating a new reference on every render. This matters when the child is memoized.',
    recommendation: 'If the child is memoized, wrap the handler in useCallback or move it out.',
  },
  'state-mutation': {
    category: 'bug',
    severity: 'high',
    title: 'Direct state mutation',
    description:
      'State is mutated in place instead of being replaced through its setter, so React may not re-render.',
    recommendation: 'Pass a new object or array to the state setter.',
  },
  'unsafe-html': {
    category: 'security',
    severity: 'medium',
    title: 'Raw HTML injected with dangerouslySetInnerHTML',
    description:
      'A non-literal value is inserted as raw HTML. If any part of it comes from users, this is a cross-site scripting risk.',
    recommendation: 'Render it as text, or sanitize it first with a library such as DOMPurify.',
  },
  'effect-without-cleanup': {
    category: 'bug',
    severity: 'medium',
    title: 'Effect starts a listener or timer and never stops it',
    description:
      'The effect subscribes to something but returns no cleanup, so it stays active after unmount and piles up on re-runs.',
    recommendation: 'Return a function from the effect that removes, clears or disconnects it.',
  },
  'img-without-alt': {
    category: 'code-quality',
    severity: 'medium',
    title: 'Image without alt text',
    description: 'Screen readers cannot describe an image that has no alt attribute.',
    recommendation: 'Describe the image in alt, or use alt="" if it is purely decorative.',
  },
  'click-without-keyboard': {
    category: 'code-quality',
    severity: 'medium',
    title: 'Click handler that keyboard users cannot reach',
    description:
      'A non-interactive element handles clicks with no role or key handler, so it cannot be used without a mouse.',
    recommendation: 'Use a <button>, or add a role, tabIndex and a key handler.',
  },
});

const MUTATORS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill']);

type Report = (kind: Kind, node: ts.Node) => void;

const OBSERVERS =
  /^(?:WebSocket|EventSource|IntersectionObserver|ResizeObserver|MutationObserver)$/u;
const STATIC_TAGS = /^(?:div|span|p|li|ul|ol|img|td|tr|section|article|header|footer)$/u;

/** Whether this call or `new` starts something that keeps running. */
function subscribes(node: ts.Node): boolean {
  if (ts.isNewExpression(node)) {
    return OBSERVERS.test(node.expression.getText());
  }
  if (!ts.isCallExpression(node)) {
    return false;
  }
  const callee = node.expression.getText();
  if (/(^|\.)addEventListener$/u.test(callee)) {
    // `once` and an abort `signal` remove the listener on their own.
    return !/\b(?:once|signal)\b/u.test(node.arguments[2]?.getText() ?? '');
  }
  return /(^|\.)setInterval$|\.subscribe$/u.test(callee);
}

function contains(node: ts.Node, test: (child: ts.Node) => boolean): boolean {
  return (
    test(node) || ts.forEachChild(node, (child) => contains(child, test) || undefined) === true
  );
}

/** True for an effect callback that subscribes and returns no cleanup. */
function leaks(node: ts.CallExpression): boolean {
  const callback = node.arguments[0];
  return (
    /(^|\.)use(?:Layout)?Effect$/u.test(node.expression.getText()) &&
    callback !== undefined &&
    (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
    // A concise body returns what it calls, which is often the unsubscribe.
    ts.isBlock(callback.body) &&
    returned(callback).length === 0 &&
    contains(callback.body, subscribes)
  );
}

/** `JSON.stringify(x).replace(/</g, '\\u003c')`, the safe way to emit JSON-LD. */
function isEscapedJson(node: ts.Expression): boolean {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) {
    return false;
  }
  const [pattern, replacement] = node.arguments;
  const json = node.expression.expression;
  return (
    node.expression.name.text === 'replace' &&
    pattern?.getText() === '/</g' &&
    replacement !== undefined &&
    ts.isStringLiteralLike(replacement) &&
    replacement.text.toLowerCase() === '\\u003c' &&
    ts.isCallExpression(json) &&
    json.expression.getText() === 'JSON.stringify'
  );
}

/** Missing alt text and mouse-only controls on plain HTML elements. */
function inspectElement(
  element: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  report: Report,
): void {
  const tag = element.tagName.getText();
  const properties = element.attributes.properties;
  // A spread may supply what looks missing.
  if (properties.some(ts.isJsxSpreadAttribute)) {
    return;
  }
  const names = new Set(
    properties.filter(ts.isJsxAttribute).map((attribute) => attribute.name.getText()),
  );
  if (tag === 'img' && !names.has('alt') && !names.has('aria-hidden')) {
    report('img-without-alt', element);
  }
  if (
    STATIC_TAGS.test(tag) &&
    names.has('onClick') &&
    !['role', 'onKeyDown', 'onKeyUp', 'onKeyPress'].some((name) => names.has(name))
  ) {
    report('click-without-keyboard', element);
  }
}

/** JSX elements a callback body can evaluate to without a key. */
function unkeyed(node: ts.Expression): ts.Node[] {
  if (ts.isParenthesizedExpression(node)) {
    return unkeyed(node.expression);
  }
  if (ts.isConditionalExpression(node)) {
    return [...unkeyed(node.whenTrue), ...unkeyed(node.whenFalse)];
  }
  if (ts.isBinaryExpression(node)) {
    return unkeyed(node.right);
  }
  if (ts.isJsxFragment(node)) {
    return [node];
  }
  if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
    const element = ts.isJsxElement(node) ? node.openingElement : node;
    // A spread may supply the key, so it is not reported.
    const mayHaveKey = element.attributes.properties.some(
      (attribute) => ts.isJsxSpreadAttribute(attribute) || attribute.name.getText() === 'key',
    );
    return mayHaveKey ? [] : [node];
  }
  return [];
}

/** Return expressions of a function, not counting nested functions. */
function returned(callback: ts.ArrowFunction | ts.FunctionExpression): ts.Expression[] {
  if (!ts.isBlock(callback.body)) {
    return [callback.body];
  }
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isReturnStatement(node) && node.expression !== undefined) {
      found.push(node.expression);
    } else if (!ts.isFunctionLike(node)) {
      ts.forEachChild(node, visit);
    }
  };
  visit(callback.body);
  return found;
}

/** The variable at the start of `a.b[0].c`. */
function rootName(node: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    return rootName(node.expression);
  }
  return ts.isIdentifier(node) ? node.text : undefined;
}

/** Name bound by `const [name, setName] = useState(...)`. */
function stateName(node: ts.Node): string | undefined {
  if (
    !ts.isVariableDeclaration(node) ||
    !ts.isArrayBindingPattern(node.name) ||
    node.initializer === undefined ||
    !ts.isCallExpression(node.initializer) ||
    !/(^|\.)useState$/u.test(node.initializer.expression.getText())
  ) {
    return undefined;
  }
  const first = node.name.elements[0];
  return first !== undefined && ts.isBindingElement(first) && ts.isIdentifier(first.name)
    ? first.name.text
    : undefined;
}

/** Walks one file. `state` holds the useState names visible at each node. */
function inspect(node: ts.Node, state: ReadonlySet<string>, report: Report): void {
  let visible = state;
  if (ts.isBlock(node)) {
    const names = node.statements
      .filter(ts.isVariableStatement)
      .flatMap((statement) => statement.declarationList.declarations.map(stateName))
      .filter((name) => name !== undefined);
    if (names.length > 0) {
      visible = new Set([...state, ...names]);
    }
  }
  // A parameter with the same name shadows the state variable.
  if (ts.isFunctionLike(node)) {
    const shadowed = new Set(node.parameters.map((parameter) => parameter.name.getText()));
    visible = new Set([...visible].filter((name) => !shadowed.has(name)));
  }
  const isState = (target: ts.Expression): boolean => {
    const name = rootName(target);
    return name !== undefined && visible.has(name);
  };

  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    inspectElement(node, report);
  }
  if (ts.isCallExpression(node) && leaks(node)) {
    report('effect-without-cleanup', node);
  }

  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const method = node.expression.name.text;
    const callback = node.arguments[0];
    if (
      (method === 'map' || method === 'flatMap') &&
      callback !== undefined &&
      (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
    ) {
      returned(callback)
        .flatMap(unkeyed)
        .forEach((element) => report('missing-key-in-list', element));
    }
    if (MUTATORS.has(method) && isState(node.expression.expression)) {
      report('state-mutation', node);
    }
  }

  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
    (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left)) &&
    // Assigning `ref.current` is how refs held in state are meant to be used.
    !(ts.isPropertyAccessExpression(node.left) && node.left.name.text === 'current') &&
    isState(node.left)
  ) {
    report('state-mutation', node);
  }

  if (ts.isJsxAttribute(node) && node.initializer && ts.isJsxExpression(node.initializer)) {
    const value = node.initializer.expression;
    const name = node.name.getText();
    const tag = node.parent.parent.tagName.getText();
    if (name === 'dangerouslySetInnerHTML' && value !== undefined) {
      const html =
        ts.isObjectLiteralExpression(value) &&
        value.properties.find(
          (property) => ts.isPropertyAssignment(property) && property.name.getText() === '__html',
        );
      const safe =
        html &&
        ts.isPropertyAssignment(html) &&
        (ts.isStringLiteralLike(html.initializer) || isEscapedJson(html.initializer));
      if (!safe) {
        report('unsafe-html', node);
      }
    } else if (
      /^[A-Z]|\./u.test(tag) &&
      value !== undefined &&
      (ts.isArrowFunction(value) || ts.isFunctionExpression(value))
    ) {
      report('inline-function-prop', node);
    }
  }

  ts.forEachChild(node, (child) => inspect(child, visible, report));
}

/**
 * Syntax-tree checks for React mistakes that the hooks lint rules do not
 * cover. Nothing is executed or type-checked, so findings stay 'suspected'.
 */
export class ReactPerformanceAnalyzer implements Analyzer {
  public readonly id = REACT_PERF_ID;
  public readonly name = REACT_PERF_NAME;

  public applicability(
    project: ProjectInfo,
  ): { kind: 'applicable' } | { kind: 'not-applicable'; reason: string } {
    if (!project.frameworks.includes('React')) {
      return {
        kind: 'not-applicable',
        reason: 'Project does not use React.',
      };
    }
    if (!project.files.some((file) => isLintableFile(file))) {
      return {
        kind: 'not-applicable',
        reason: 'No JavaScript or TypeScript sources to analyze for React patterns.',
      };
    }
    return { kind: 'applicable' };
  }

  public async analyze(project: ProjectInfo, context?: AnalyzerContext): Promise<readonly Issue[]> {
    const issues: Issue[] = [];

    for (const file of lintableFiles(project.files)) {
      const content = await readProjectSource(project.root, file, context?.files);
      if (content === undefined) {
        continue;
      }
      const source = ts.createSourceFile(
        file,
        content,
        ts.ScriptTarget.Latest,
        true,
        /\.[cm]?ts$/u.test(file)
          ? ts.ScriptKind.TS
          : file.endsWith('.tsx')
            ? ts.ScriptKind.TSX
            : ts.ScriptKind.JSX,
      );
      const lines = content.split(/\r?\n/u);
      inspect(source, new Set(), (kind, node) => {
        const start = source.getLineAndCharacterOfPosition(node.getStart(source));
        issues.push(
          buildIssue({
            ...RULES[kind],
            confidence: 'suspected',
            file,
            startLine: start.line + 1,
            endLine: source.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
            startColumn: start.character + 1,
            fixability: 'manual-only',
            source: REACT_PERF_ID,
            evidence: makeEvidence(kind, lines[start.line]?.trim().slice(0, 200), { kind }),
          }),
        );
      });
    }

    return issues;
  }
}
