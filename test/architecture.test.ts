import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';
import { matchAutomaticCheckRun, parsePrWorkspaceArtifactName, workspaceArtifactName } from '../scripts/review-protocol.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const listTs = (dir: string) => readdirSync(path.join(root, dir)).filter(name => name.endsWith('.ts')).map(name => `${dir}/${name}`).sort();
const scriptFiles = listTs('scripts');
const extensionFiles = listTs('.github/pi-extensions');

test('tsconfig covers all production and test TypeScript directories', () => {
  const tsconfig = JSON.parse(readFileSync(path.join(root, 'tsconfig.json'), 'utf8')) as { include: string[] };
  for (const pattern of ['worker/src/**/*.ts', 'scripts/**/*.ts', '.github/pi-extensions/**/*.ts', 'test/**/*.ts']) {
    assert.ok(tsconfig.include.includes(pattern), `tsconfig.json must include ${pattern}`);
  }
});

test('CLI entrypoints, protocol constants, and process.env handling stay canonical', () => {
  const isProcessEnv = (expr: ts.Expression) =>
    ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'process' && expr.name.text === 'env';

  for (const file of [...scriptFiles, ...extensionFiles, 'worker/src/index.ts']) {
    const text = readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(text, /import\.meta\.url\s*===\s*`file:\/\//, `${file} must use isMainModule() or pathToFileURL`);
    if (file !== 'scripts/review-protocol.ts' && !file.startsWith('worker/')) {
      assert.doesNotMatch(text, /\/\^\[0-9a-f\]\{40\}\$\//, `${file} should import shaPattern from review-protocol.ts`);
      assert.doesNotMatch(text, /review-completed-workspace-/, `${file} should use workspaceArtifactName/parsePrWorkspaceArtifactName`);
    }
  }
  for (const file of scriptFiles) {
    const source = ts.createSourceFile(file, readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.ES2022, true);
    const visit = (node: ts.Node) => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left)) && isProcessEnv(node.left.expression)) {
        assert.fail(`${file} must pass explicit parameters instead of assigning to process.env`);
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'Object'
        && node.expression.name.text === 'assign' && node.arguments.length > 0 && isProcessEnv(node.arguments[0])) {
        assert.fail(`${file} must pass explicit parameters instead of Object.assign(process.env, ...)`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
});

test('review-protocol parses Check external IDs and workspace artifact names deterministically', () => {
  const base = 'a'.repeat(40), head = 'b'.repeat(40);
  assert.deepEqual(
    matchAutomaticCheckRun(`1:7:${base}:${head}:automatic:99:2`, { repositoryId: '1', pullNumber: '7', headSha: head, baseSha: base }),
    { id: '99', attempt: '2', baseSha: base },
  );
  assert.equal(matchAutomaticCheckRun(`1:7:${base}:${head}:pr_comment:99:2`, { repositoryId: '1', pullNumber: '7', headSha: head }), null);
  assert.equal(matchAutomaticCheckRun('invalid', { repositoryId: '1', pullNumber: '7', headSha: head }), null);
  const artifact = workspaceArtifactName({ published: true, repositoryId: '1', pullNumber: '7', source: 'automatic', runId: '99', runAttempt: '2' });
  assert.equal(artifact, 'review-completed-workspace-1-7-automatic-99-2');
  assert.deepEqual(parsePrWorkspaceArtifactName(artifact, '1', '7'), { published: true, source: 'automatic', runId: '99', runAttempt: '2' });
  assert.equal(parsePrWorkspaceArtifactName('review-workspace-1-7-thread-99-1', '1', '7'), null);
  assert.equal(parsePrWorkspaceArtifactName('review-draft-workspace-1-7-automatic-99-1', '1', '7'), null);
});
