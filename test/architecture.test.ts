import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { data, Evaluator, Lexer, Parser } from '@actions/expressions';
import { cruise, type IConfiguration } from 'dependency-cruiser';
import ts from 'typescript';
import { parse } from 'yaml';
import { githubHeaders, githubRequest } from '../scripts/github-api.ts';
import { auditCheckName, matchAutomaticCheckRun, parsePrWorkspaceArtifactName, workspaceArtifactName } from '../scripts/review-protocol.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const listTs = (baseDir: string, dir: string) =>
  readdirSync(path.join(baseDir, dir), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
    .map(entry => `${dir}/${path.relative(path.join(baseDir, dir), path.join(entry.parentPath, entry.name)).split(path.sep).join('/')}`)
    .sort();

function findProcessEnvMutations(filename: string, text: string): string[] {
  const source = ts.createSourceFile(filename, text, ts.ScriptTarget.ES2022, true);
  const violations: string[] = [];
  const isProcess = (expr: ts.Expression) => ts.isIdentifier(expr) && expr.text === 'process';
  const isProcessEnv = (expr: ts.Expression) =>
    (ts.isPropertyAccessExpression(expr) && isProcess(expr.expression) && expr.name.text === 'env')
    || (ts.isElementAccessExpression(expr) && isProcess(expr.expression)
      && (ts.isStringLiteral(expr.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(expr.argumentExpression))
      && expr.argumentExpression.text === 'env');
  const isProcessEnvTarget = (expr: ts.Expression) =>
    isProcessEnv(expr) || ((ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) && isProcessEnv(expr.expression));

  const visit = (node: ts.Node) => {
    if (ts.isBinaryExpression(node)
      && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      && isProcessEnvTarget(node.left)) {
      violations.push(`assignment to process.env (${ts.tokenToString(node.operatorToken.kind)})`);
    } else if (ts.isDeleteExpression(node) && isProcessEnvTarget(node.expression)) {
      violations.push('delete on process.env');
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
      const target = `${node.expression.expression.text}.${node.expression.name.text}`;
      if (['Object.assign', 'Object.defineProperty', 'Object.defineProperties', 'Reflect.set', 'Reflect.deleteProperty'].includes(target)
        && node.arguments.length > 0 && (isProcessEnv(node.arguments[0]) || isProcess(node.arguments[0]))) {
        violations.push(`${target}(process[.env], ...)`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
}

const forbiddenPureGlobals = new Set([
  'fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource', 'require', 'console', 'process',
  'globalThis', 'global', 'window', 'self', 'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'eval', 'Function',
]);

function findPureGlobalIo(filename: string, text: string): string[] {
  const source = ts.createSourceFile(filename, text, ts.ScriptTarget.ES2022, true);
  const violations: string[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const isNonValueName = (ts.isPropertyAccessExpression(parent) && parent.name === node)
        || (ts.isPropertyAssignment(parent) && parent.name === node)
        || (ts.isPropertySignature(parent) && parent.name === node)
        || (ts.isMethodSignature(parent) && parent.name === node)
        || (ts.isMethodDeclaration(parent) && parent.name === node);
      if (!isNonValueName && forbiddenPureGlobals.has(node.text)) {
        violations.push(`global ${node.text}`);
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      violations.push('dynamic import()');
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
}

const rawFileEntrypoint = /import\.meta\.url\s*===?\s*(?:`|['"])file:\/\/|(?:`file:\/\/[^`]*`|['"]file:\/\/[^'"]*['"]\s*\+[^;\n]+)\s*===?\s*import\.meta\.url/;

function findCanonicalViolations(baseDir: string, dirs: string[]): string[] {
  const violations: string[] = [];
  for (const dir of dirs) {
    for (const file of listTs(baseDir, dir)) {
      const text = readFileSync(path.join(baseDir, file), 'utf8');
      if (rawFileEntrypoint.test(text)) violations.push(`${file}: raw file:// entrypoint check`);
      if (file !== 'scripts/review-protocol.ts' && !file.startsWith('worker/')) {
        if (/\/\^\[0-9a-f\]\{40\}\$\//.test(text)) violations.push(`${file}: duplicate shaPattern`);
        if (/review-completed-workspace-/.test(text)) violations.push(`${file}: hardcoded workspace artifact prefix`);
      }
      if (file.startsWith('scripts/')) {
        for (const mutation of findProcessEnvMutations(file, text)) violations.push(`${file}: ${mutation}`);
      }
    }
  }
  return violations;
}

test('tsconfig covers all production and test TypeScript directories', () => {
  const tsconfig = JSON.parse(readFileSync(path.join(root, 'tsconfig.json'), 'utf8')) as { include: string[] };
  for (const pattern of ['worker/src/**/*.ts', 'scripts/**/*.ts', '.github/pi-extensions/**/*.ts', 'test/**/*.ts']) {
    assert.ok(tsconfig.include.includes(pattern), `tsconfig.json must include ${pattern}`);
  }
});

test('CLI entrypoints, protocol constants, and process.env handling stay canonical', (t) => {
  assert.deepEqual(findCanonicalViolations(root, ['scripts', '.github/pi-extensions', 'worker/src']), []);

  // Verify nested CLIs are discovered recursively and raw file:// checks are rejected while pathToFileURL passes.
  const dir = mkdtempSync(path.join(tmpdir(), 'arch-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'scripts/cli'), { recursive: true });
  writeFileSync(path.join(dir, 'scripts/cli/tool.ts'), 'if (import.meta.url === `file://${process.argv[1]}`) main();\n');
  assert.equal(findCanonicalViolations(dir, ['scripts']).length, 1);
  writeFileSync(path.join(dir, 'scripts/cli/tool.ts'), 'import { pathToFileURL } from "node:url";\nif (import.meta.url === pathToFileURL(process.argv[1]).href) main();\n');
  assert.deepEqual(findCanonicalViolations(dir, ['scripts']), []);

  // Verify the process.env guard catches replacements, compound/default assignments, and deletions while allowing reads and child env clones.
  assert.ok(findProcessEnvMutations('fixture.ts', "process.env = { ...process.env, REVIEW_CHECKPOINT_HEAD: 'abc' };").length > 0);
  assert.ok(findProcessEnvMutations('fixture.ts', "process.env.REVIEW_CHECKPOINT_HEAD ??= 'abc';").length > 0);
  assert.ok(findProcessEnvMutations('fixture.ts', 'delete process.env.GH_TOKEN;').length > 0);
  assert.ok(findProcessEnvMutations('fixture.ts', "Object.assign(process.env, { FOO: '1' });").length > 0);
  assert.deepEqual(findProcessEnvMutations('fixture.ts', "const x = process.env.GH_TOKEN; exec('gh', [], { env: { ...process.env, GH_TOKEN: x } });"), []);
});

test('dependency-cruiser rules reject cycles, unclassified scripts, layer inversions, and transitive I/O in review-render', async (t) => {
  const { default: depcruiseConfig } = await import(pathToFileURL(path.join(root, '.dependency-cruiser.mjs')).href) as { default: IConfiguration };
  const dir = mkdtempSync(path.join(tmpdir(), 'arch-depcruise-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  const runCruise = async () => {
    const res = await cruise(['scripts'], {
      baseDir: dir, validate: true, ruleSet: { forbidden: depcruiseConfig.forbidden }, tsPreCompilationDeps: true,
    });
    return typeof res.output === 'string' ? [] : res.output.summary.violations.map(v => v.rule.name);
  };

  // Acyclic domain -> foundation and domain -> domain pass; template-literal back-edge triggers no-circular.
  writeFileSync(path.join(dir, 'scripts/review-language.ts'), 'export const text = () => "ok";\n');
  writeFileSync(path.join(dir, 'scripts/prepare-review-sources.ts'), 'import { text } from "./review-language.ts";\nexport const src = () => text();\n');
  writeFileSync(path.join(dir, 'scripts/prepare-review-input.ts'), 'import { src } from "./prepare-review-sources.ts";\nexport const input = () => src();\n');
  assert.deepEqual(await runCruise(), []);
  writeFileSync(path.join(dir, 'scripts/prepare-review-sources.ts'), 'export const load = () => import(`./prepare-review-input.ts`);\n');
  assert.ok((await runCruise()).includes('no-circular'));

  // Domain cannot import orchestration (named or renamed/unclassified).
  writeFileSync(path.join(dir, 'scripts/prepare-review-sources.ts'), 'export const src = () => "ok";\n');
  writeFileSync(path.join(dir, 'scripts/publish-review.ts'), 'export const pub = () => 1;\n');
  writeFileSync(path.join(dir, 'scripts/prepare-review-input.ts'), 'import { pub } from "./publish-review.ts";\nexport const input = () => pub();\n');
  assert.ok((await runCruise()).includes('domain-no-orchestration'));
  rmSync(path.join(dir, 'scripts/publish-review.ts'));
  writeFileSync(path.join(dir, 'scripts/publish-github-review.ts'), 'export const pub = () => 1;\n');
  writeFileSync(path.join(dir, 'scripts/prepare-review-input.ts'), 'import { pub } from "./publish-github-review.ts";\nexport const input = () => pub();\n');
  assert.ok((await runCruise()).includes('scripts-target-must-be-classified'));
  writeFileSync(path.join(dir, 'scripts/prepare-review-input.ts'), 'import { text } from "./review-language.ts";\nexport const input = () => text();\n');
  assert.ok((await runCruise()).includes('scripts-orphan-must-be-classified'));
  rmSync(path.join(dir, 'scripts/publish-github-review.ts'));

  // review-render may import pure protocol/language helpers but cannot reach CLI env readers or direct/transitive I/O.
  writeFileSync(path.join(dir, 'scripts/review-protocol.ts'), 'export const auditCheckName = "Agentic Review / audit";\n');
  writeFileSync(path.join(dir, 'scripts/cli.ts'), 'export const requiredEnv = (k: string) => process.env[k] ?? "";\n');
  writeFileSync(path.join(dir, 'scripts/write-review-input.ts'), 'import { writeFileSync } from "node:fs";\nexport const save = () => writeFileSync("x", "y");\n');
  writeFileSync(path.join(dir, 'scripts/review-render.ts'), 'import { text } from "./review-language.ts";\nimport { auditCheckName } from "./review-protocol.ts";\nexport const render = () => text() + auditCheckName;\n');
  assert.deepEqual(await runCruise(), []);
  writeFileSync(path.join(dir, 'scripts/review-render.ts'), 'import { writeFile } from "node:fs/promises";\nexport const render = () => writeFile("x", "y");\n');
  assert.ok((await runCruise()).includes('pure-modules-no-io'));
  writeFileSync(path.join(dir, 'scripts/review-render.ts'), 'import { requiredEnv } from "./cli.ts";\nexport const render = () => requiredEnv("REVIEW_LANGUAGE");\n');
  assert.ok((await runCruise()).includes('pure-modules-only-pure'));
  writeFileSync(path.join(dir, 'scripts/review-render.ts'), 'import { save } from "./write-review-input.ts";\nexport const render = () => save();\n');
  assert.ok((await runCruise()).includes('pure-modules-only-pure'));

  // All pure modules must also avoid unimported global I/O such as fetch, console, globalThis, or process I/O.
  const purePattern = new RegExp(String(depcruiseConfig.forbidden!.find(r => r.name === 'pure-modules-no-io')!.from.path));
  for (const file of listTs(root, 'scripts').filter(f => purePattern.test(f))) {
    assert.deepEqual(findPureGlobalIo(file, readFileSync(path.join(root, file), 'utf8')), [], `${file} must not use global I/O`);
  }
  assert.ok(findPureGlobalIo('scripts/review-render.ts', 'export function buildFooter(url: string) { void fetch(url); return url; }').length > 0);
  assert.ok(findPureGlobalIo('scripts/review-render.ts', 'export function buildFooter(url: string) { console.debug("Rendering review footer"); return url; }').length > 0);
  assert.ok(findPureGlobalIo('scripts/review-render.ts', 'export const probe = (url: string) => globalThis.fetch(url);').length > 0);
  assert.ok(findPureGlobalIo('scripts/review-render.ts', 'export const log = (s: string) => process.stdout.write(s);').length > 0);
  assert.ok(findPureGlobalIo('scripts/review-render.ts', 'export const mod = () => process.getBuiltinModule("node:fs");').length > 0);
  assert.deepEqual(findPureGlobalIo('scripts/review-render.ts', 'export const buildFooter = (url: string) => `[Workspace](${url})`;'), []);
});

test('workflow Check creation and workspace artifact names share review-protocol.ts with recovery readers', async (t) => {
  const workflow = parse(readFileSync(path.join(root, '.github/workflows/review-execution.yml'), 'utf8'));
  const steps = workflow.jobs.review.steps as Array<{ id?: string; env?: Record<string, string>; with?: Record<string, string> }>;
  const reviewCheck = steps.find(step => step.id === 'review-check')!;
  const archive = steps.find(step => step.id === 'review-workspace')!;
  const workspace = mkdtempSync(path.join(tmpdir(), 'arch-workflow-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  symlinkSync(root, path.join(workspace, 'control'), 'dir');

  const evalActionsExpr = (template: string, contextObj: Record<string, unknown>) => {
    const context = JSON.parse(JSON.stringify(contextObj), data.reviver);
    const contexts = Object.keys(contextObj);
    return template.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expression: string) => {
      const parsed = new Parser(new Lexer(expression).lex().tokens, contexts, []).parse();
      return new Evaluator(parsed, context).evaluate().coerceString();
    });
  };

  const base = 'a'.repeat(40), head = 'b'.repeat(40);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const runCheck = async (source: 'automatic' | 'pr_comment' | 'thread') => {
    const workflowContext = {
      inputs: { repository: 'owner/repo', repository_id: '1', pull_number: '7', trigger_source: source },
      steps: { snapshot: { outputs: { base_sha: base, head_sha: head } } },
      github: { run_id: '99', run_attempt: '2' },
    };
    const stepEnv = Object.fromEntries(
      Object.entries(reviewCheck.env ?? {}).map(([k, v]) => [k, evalActionsExpr(v, workflowContext)]),
    );
    const outputs: Record<string, string> = {};
    let createdCheck: Record<string, unknown> | undefined;
    await new AsyncFunction('process', 'core', 'github', reviewCheck.with!.script)(
      {
        env: {
          GITHUB_WORKSPACE: workspace, GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'control/review',
          GITHUB_RUN_ID: '99', REVIEW_LANGUAGE: 'en', ...stepEnv,
        },
      },
      { setOutput: (name: string, value: string) => { outputs[name] = value; } },
      { rest: { checks: { create: async (payload: Record<string, unknown>) => { createdCheck = payload; return { data: { id: 42 } }; } } } },
    );
    return { createdCheck, outputs, workflowContext };
  };

  const automatic = await runCheck('automatic');
  assert.throws(() => evalActionsExpr('${{ steps.snapshot.outputs["head_sha"] }}', automatic.workflowContext));
  assert.equal(automatic.createdCheck?.name, auditCheckName);
  assert.deepEqual(
    matchAutomaticCheckRun(automatic.createdCheck?.external_id, { repositoryId: '1', pullNumber: '7', headSha: head, baseSha: base }),
    { id: '99', attempt: '2', baseSha: base },
  );
  for (const source of ['automatic', 'pr_comment', 'thread'] as const) {
    const run = source === 'automatic' ? automatic : await runCheck(source);
    assert.equal(run.createdCheck?.owner, 'owner');
    assert.equal(run.createdCheck?.repo, 'repo');
    assert.equal(run.createdCheck?.head_sha, head);
    assert.equal(run.createdCheck?.details_url, 'https://github.com/control/review/actions/runs/99');
    if (source !== 'automatic') {
      assert.equal(run.createdCheck?.name, 'Agentic Review / requested');
      assert.equal(run.createdCheck?.external_id, `1:7:${base}:${head}:${source}:99:2`);
      assert.equal(matchAutomaticCheckRun(run.createdCheck?.external_id, { repositoryId: '1', pullNumber: '7', headSha: head, baseSha: base }), null);
    }
    for (const [outcome, published] of [['success', true], ['failure', false]] as const) {
      const name = evalActionsExpr(archive.with!.name, {
        steps: { 'publish-review': { outcome }, 'review-check': { outputs: run.outputs } },
      });
      assert.equal(name, workspaceArtifactName({ published, repositoryId: '1', pullNumber: '7', source, runId: '99', runAttempt: '2' }));
      assert.deepEqual(
        parsePrWorkspaceArtifactName(name, '1', '7'),
        source === 'thread' ? null : { published, source, runId: '99', runAttempt: '2' },
      );
    }
  }
  assert.equal(parsePrWorkspaceArtifactName('review-draft-workspace-1-7-automatic-99-1', '1', '7'), null);
});

test('githubRequest and githubHeaders share identical default headers and add Content-Type only with a body', async () => {
  const toRecord = (headers?: HeadersInit) => {
    const out: Record<string, string> = {};
    new Headers(headers).forEach((value, key) => { out[key] = value; });
    return out;
  };
  const seen: Array<Record<string, string>> = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    seen.push(toRecord(init?.headers));
    return Response.json({ ok: true });
  };
  await githubRequest({ url: 'https://api.github.test/get', token: 't1', fetchImpl });
  await githubRequest({ url: 'https://api.github.test/post', token: 't2', init: { method: 'POST', body: '{}' }, fetchImpl });
  assert.deepEqual(seen[0], toRecord(githubHeaders('t1')));
  assert.deepEqual(seen[1], toRecord(githubHeaders('t2', true)));
  assert.equal(seen[0]['content-type'], undefined);
  assert.equal(seen[1]['content-type'], 'application/json');
});
