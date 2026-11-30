import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));

function listTypeScriptFiles(directory: string): string[] {
  const full = path.join(root, directory);
  const results: string[] = [];
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const relative = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) results.push(...listTypeScriptFiles(relative));
    else if (entry.name.endsWith('.ts')) results.push(relative);
  }
  return results.sort();
}

function collectLocalImports(relativeFile: string): string[] {
  const full = path.join(root, relativeFile);
  const source = ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.ES2022, true);
  const imports = new Set<string>();
  const resolveSpecifier = (specifier: string) => {
    if (!specifier.startsWith('.')) return;
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relativeFile), specifier));
    imports.add(resolved);
  };
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      resolveSpecifier(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length === 1
      && ts.isStringLiteral(node.arguments[0])) {
      resolveSpecifier(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...imports].sort();
}

const productionFiles = [
  ...listTypeScriptFiles('scripts'),
  ...listTypeScriptFiles('worker/src'),
  ...listTypeScriptFiles('.github/pi-extensions'),
];

test('tsconfig covers all production and test TypeScript directories', () => {
  const tsconfig = JSON.parse(readFileSync(path.join(root, 'tsconfig.json'), 'utf8')) as { include: string[] };
  for (const pattern of ['worker/src/**/*.ts', 'scripts/**/*.ts', '.github/pi-extensions/**/*.ts', 'test/**/*.ts']) {
    assert.ok(tsconfig.include.includes(pattern), `tsconfig.json must include ${pattern}`);
  }
});

test('runtime boundary isolation: worker and standalone fast-mode config have no cross-directory script imports', () => {
  for (const file of listTypeScriptFiles('worker/src')) {
    const deps = collectLocalImports(file);
    assert.deepEqual(deps.filter(dep => !dep.startsWith('worker/')), [], `${file} must stay isolated in worker/`);
  }
  // Runtime tests copy configure-review-fast-mode.ts standalone into an isolated sandbox.
  assert.deepEqual(
    collectLocalImports('scripts/configure-review-fast-mode.ts'),
    [],
    'scripts/configure-review-fast-mode.ts must stay self-contained without local imports',
  );
  for (const file of productionFiles) {
    const deps = collectLocalImports(file);
    assert.deepEqual(deps.filter(dep => dep.startsWith('test/')), [], `${file} must never import test files`);
  }
});

test('Pi extensions depend only on scripts and never form reverse dependencies from scripts', () => {
  for (const file of listTypeScriptFiles('scripts')) {
    const deps = collectLocalImports(file);
    assert.deepEqual(
      deps.filter(dep => dep.startsWith('.github/pi-extensions/') || dep.startsWith('worker/')),
      [],
      `${file} must not import Pi extensions or worker modules`,
    );
  }
});

test('CLI entrypoints use canonical pathToFileURL matching instead of fragile file:// template strings', () => {
  for (const file of productionFiles) {
    const text = readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(
      text,
      /import\.meta\.url\s*===\s*`file:\/\//,
      `${file} must use isMainModule() or pathToFileURL(process.argv[1]).href`,
    );
  }
});

test('foundation modules stay low-level with no upward imports into domain or orchestration scripts', () => {
  const foundation = new Set([
    'scripts/review-protocol.ts',
    'scripts/github-api.ts',
    'scripts/git.ts',
    'scripts/review-result.ts',
    'scripts/review-language.ts',
    'scripts/review-budget.ts',
    'scripts/review-pricing.ts',
    'scripts/review-usage.ts',
    'scripts/publication.ts',
    'scripts/review-render.ts',
    'scripts/review-diff-lines.ts',
    'scripts/write-review-input.ts',
    'scripts/load-review-prompt.ts',
  ]);
  for (const file of foundation) {
    const deps = collectLocalImports(file);
    assert.deepEqual(
      deps.filter(dep => !foundation.has(dep)),
      [],
      `Foundation module ${file} must depend only on foundation modules`,
    );
  }
  const pureRendering = readFileSync(path.join(root, 'scripts/review-render.ts'), 'utf8');
  assert.doesNotMatch(pureRendering, /from\s+['"]node:(?:fs|child_process|http|https)/, 'scripts/review-render.ts must stay pure without I/O imports');
});

test('production TypeScript module graph has no circular dependencies (static or dynamic)', () => {
  const graph = new Map(productionFiles.map(file => [file, collectLocalImports(file)]));
  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];
  const cycles: string[] = [];

  const dfs = (node: string) => {
    state.set(node, 'visiting');
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (state.get(next) === 'visiting') {
        cycles.push([...stack.slice(stack.indexOf(next)), next].join(' -> '));
      } else if (!state.has(next) && graph.has(next)) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 'visited');
  };

  for (const file of productionFiles) {
    if (!state.has(file)) dfs(file);
  }
  assert.deepEqual(cycles, [], `Circular dependencies found:\n${cycles.join('\n')}`);
});

test('in-process orchestrators pass typed arguments instead of mutating process.env', () => {
  const isProcessEnv = (expr: ts.Expression): boolean =>
    ts.isPropertyAccessExpression(expr)
    && ts.isIdentifier(expr.expression) && expr.expression.text === 'process'
    && expr.name.text === 'env';

  for (const file of listTypeScriptFiles('scripts')) {
    const full = path.join(root, file);
    const source = ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.ES2022, true);
    const visit = (node: ts.Node) => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = node.left;
        if ((ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) && isProcessEnv(left.expression)) {
          assert.fail(`${file} must pass explicit parameters instead of assigning to process.env`);
        }
      }
      if (ts.isCallExpression(node)
        && ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'Object'
        && node.expression.name.text === 'assign'
        && node.arguments.length > 0 && isProcessEnv(node.arguments[0])) {
        assert.fail(`${file} must pass explicit parameters instead of Object.assign(process.env, ...)`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
});
