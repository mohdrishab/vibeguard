import { afterEach, describe, expect, it } from 'vitest';

import { createTestProject, minimalPackageJson, packageJsonText } from '@closed-door/testing';
import { ReactPerformanceAnalyzer } from './react-performance-analyzer.js';

const disposables: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(disposables.splice(0).map((dispose) => dispose()));
});

async function fixtureProject(files: Record<string, string>): Promise<string> {
  const project = await createTestProject(files);
  disposables.push(project.dispose);
  return project.root;
}

function projectInfo(root: string, overrides: Record<string, unknown> = {}): unknown {
  return {
    root,
    name: 'test-project',
    languages: ['typescript'],
    frameworks: ['React'],
    packageManager: 'npm' as const,
    dependencies: [],
    scripts: {},
    files: [],
    entryPoints: [],
    configFiles: [],
    ...overrides,
  };
}

describe('ReactPerformanceAnalyzer', () => {
  it('flags missing key in .map() list rendering', async () => {
    const root = await fixtureProject({
      'package.json': packageJsonText(minimalPackageJson({ dependencies: { react: '^19.0.0' } })),
      'src/List.tsx': 'items.map(item => <div>{item}</div>)\n',
    });
    const analyzer = new ReactPerformanceAnalyzer();
    const issues = await analyzer.analyze(
      projectInfo(root, {
        dependencies: ['react'],
        files: ['package.json', 'src/List.tsx'],
      }) as never,
    );

    expect(issues).toHaveLength(1);
    expect(issues[0].category).toBe('performance');
    expect(issues[0].severity).toBe('high');
    expect(issues[0].title).toBe('Missing key in rendered list');
    expect(issues[0].source).toBe('react-performance');
    expect(issues[0].location.file).toBe('src/List.tsx');
    expect(issues[0].confidence).toBe('suspected');
  });

  it('analyzes JavaScript JSX files as well as TypeScript JSX files', async () => {
    const root = await fixtureProject({
      'package.json': packageJsonText(minimalPackageJson({ dependencies: { react: '^19.0.0' } })),
      'src/App.jsx': 'items.map(item => <div>{item}</div>)\\n',
    });
    const analyzer = new ReactPerformanceAnalyzer();
    const project = projectInfo(root, {
      dependencies: ['react'],
      files: ['package.json', 'src/App.jsx'],
    });

    expect(analyzer.applicability(project as never).kind).toBe('applicable');
    const issues = await analyzer.analyze(project as never);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.confidence).toBe('suspected');
  });

  it('flags inline function prop in JSX', async () => {
    const root = await fixtureProject({
      'package.json': packageJsonText(minimalPackageJson({ dependencies: { react: '^19.0.0' } })),
      'src/App.tsx': '<Button onClick={() => doSomething()} />\n',
    });
    const analyzer = new ReactPerformanceAnalyzer();
    const issues = await analyzer.analyze(
      projectInfo(root, {
        dependencies: ['react'],
        files: ['package.json', 'src/App.tsx'],
      }) as never,
    );

    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe('low');
    expect(issues[0].title).toBe('Inline function prop in JSX');
  });

  async function scan(source: string) {
    const root = await fixtureProject({ 'src/App.tsx': source });
    return new ReactPerformanceAnalyzer().analyze(
      projectInfo(root, { files: ['src/App.tsx'] }) as never,
    );
  }
  const kinds = async (source: string) =>
    (await scan(source)).map((issue) => issue.evidence[0]?.ruleId);

  it('flags unkeyed elements from parenthesized and block callbacks', async () => {
    expect(await kinds('items.map((item) => <li>{item}</li>);\n')).toEqual(['missing-key-in-list']);
    expect(await kinds('items.map((item) => {\n  return (\n    <li />\n  );\n});\n')).toEqual([
      'missing-key-in-list',
    ]);
  });

  it('accepts keyed and spread elements', async () => {
    expect(await kinds('items.map(item => <li key={item.id}>{item.name}</li>);\n')).toEqual([]);
    expect(await kinds('items.map((item) => <Row {...item} />);\n')).toEqual([]);
  });

  it('does not flag an empty dependency array, which the hooks rules judge', async () => {
    expect(await kinds('useEffect(() => { foo(); }, []);\n')).toEqual([]);
  });

  it('flags mutation of useState values only', async () => {
    const component = (body: string) =>
      `function App() {\n  const [list, setList] = useState([]);\n  ${body}\n}\n`;
    expect(await kinds(component('list.push(1);'))).toEqual(['state-mutation']);
    expect(await kinds(component('list[0] = 1;'))).toEqual(['state-mutation']);
    expect(await kinds(component('setList([...list, 1]);'))).toEqual([]);
    // Immer-style reducers mutate a draft on purpose.
    expect(await kinds('const reducer = (state) => { state.count = 5; };\n')).toEqual([]);
  });

  it('flags an effect that subscribes without cleaning up', async () => {
    const effect = (body: string) => `useEffect(() => { ${body} }, []);\n`;
    expect(await kinds(effect("window.addEventListener('resize', f);"))).toEqual([
      'effect-without-cleanup',
    ]);
    expect(await kinds(effect('setInterval(f, 10);'))).toEqual(['effect-without-cleanup']);
    expect(
      await kinds(effect('const t = setInterval(f, 10); return () => clearInterval(t);')),
    ).toEqual([]);
    expect(await kinds(effect("el.addEventListener('load', f, { once: true });"))).toEqual([]);
    expect(await kinds('useEffect(() => store.subscribe(f), []);\n')).toEqual([]);
  });

  it('flags images without alt and mouse-only controls', async () => {
    expect(await kinds('<img src="a.png" />;\n')).toEqual(['img-without-alt']);
    expect(await kinds('<div onClick={add}>x</div>;\n')).toEqual(['click-without-keyboard']);
    expect(await kinds('<img src="a.png" alt="" />;\n')).toEqual([]);
    expect(await kinds('<button onClick={add}>x</button>;\n')).toEqual([]);
    expect(await kinds('<div role="button" onClick={add} onKeyDown={add} />;\n')).toEqual([]);
  });

  it('accepts JSON-LD that escapes <, but not plain JSON.stringify', async () => {
    const div = (html: string) => `<script dangerouslySetInnerHTML={{ __html: ${html} }} />;\n`;
    expect(await kinds(div('JSON.stringify(data).replace(/</g, "\\\\u003c")'))).toEqual([]);
    expect(await kinds(div('JSON.stringify(data)'))).toEqual(['unsafe-html']);
  });

  it('flags non-literal dangerouslySetInnerHTML', async () => {
    expect(await kinds('<div dangerouslySetInnerHTML={{ __html: bio }} />;\n')).toEqual([
      'unsafe-html',
    ]);
    expect(await kinds('<div dangerouslySetInnerHTML={{ __html: "<b/>" }} />;\n')).toEqual([]);
  });

  it('returns no issues for clean React code', async () => {
    const root = await fixtureProject({
      'package.json': packageJsonText(minimalPackageJson({ dependencies: { react: '^19.0.0' } })),
      'src/App.tsx': 'export const App = () => <div>hello</div>;\n',
    });
    const analyzer = new ReactPerformanceAnalyzer();
    const issues = await analyzer.analyze(
      projectInfo(root, {
        dependencies: ['react'],
        files: ['package.json', 'src/App.tsx'],
      }) as never,
    );

    expect(issues).toHaveLength(0);
  });

  it('is not applicable when project does not use React', async () => {
    const root = await fixtureProject({
      'package.json': packageJsonText(minimalPackageJson()),
      'src/index.ts': 'export const x = 1;\n',
    });
    const analyzer = new ReactPerformanceAnalyzer();
    const applicability = analyzer.applicability(
      projectInfo(root, {
        frameworks: [],
        files: ['package.json', 'src/index.ts'],
      }) as never,
    );

    expect(applicability).toMatchObject({
      kind: 'not-applicable',
      reason: 'Project does not use React.',
    });
  });
});
