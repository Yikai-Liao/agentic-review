import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../', import.meta.url));
const workflow = parse(await readFile(path.join(root, '.github/workflows/review-execution.yml'), 'utf8'));
const steps = workflow.jobs.review.steps;
const agent = steps.find((step: any) => step.id === 'pi-review');
const runtime = steps.find((step: any) => step.name === 'Configure Pi runtime');
const source = steps.find((step: any) => step.name === 'Checkout trusted pi-self-compact extension');

test('Trusted review workflow pins Pi, self-compact and codemode configuration', () => {
  assert.equal(agent.uses, 'shaftoe/pi-coding-agent-action@v2.32.0');
  assert.equal(agent.with.auto_compaction, true);
  assert.equal(agent.with.enable_codemode, true);
  assert.ok(agent.with.loaded_tools.trim().split(/\s+/).includes('codemode'));
  assert.ok(agent.with.loaded_tools.trim().split(/\s+/).includes('submit_review'));
  assert.ok(agent.with.extensions.includes('pi-self-compact/src/index.ts'));
  assert.match(runtime.run, /"codemode":\s*\{\s*"mode":\s*"on"\s*\}/);
  assert.match(runtime.run, /"pi-self-compact"/);
  assert.equal(source.uses, 'actions/checkout@v7.0.1');
  assert.equal(source.with.repository, 'Yikai-Liao/pi-self-compact');
  assert.equal(source.with.ref, '${{ env.PI_SELF_COMPACT_COMMIT }}');
  assert.equal(source.with.path, 'pi-self-compact');
  assert.equal(source.with['persist-credentials'], false);
  assert.equal(source.if, "${{ steps.duplicate-review.outputs.should_review == 'true' }}");
  assert.match(workflow.env.PI_SELF_COMPACT_COMMIT, /^[a-f0-9]{40}$/);
  assert.ok(!JSON.stringify(workflow).toLowerCase().includes('obsolete fold extension'));
});

test('Trusted self-compact checkout is documented', async () => {
  const docs = await readFile(path.join(root, 'docs/deploy-central-review.md'), 'utf8');
  assert.match(docs, /actions\/checkout@v7\.0\.1/);
  assert.match(docs, /Yikai-Liao\/pi-self-compact/);
});

test('Active workflow, docs and tests contain no obsolete fold extension references', async () => {
  const files = ['.github/workflows/review-execution.yml', 'renovate.json', 'docs/deploy-central-review.md', 'test/review-runtime.test.ts', 'test/pi-runtime.integration.ts'];
  for (const file of files) assert.doesNotMatch(await readFile(path.join(root, file), 'utf8'), /obsolete fold extension/i, file);
});
