import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadReviewPrompt } from '../scripts/load-review-prompt.ts';
import { buildReviewRequest, initialReviewCoverage } from '../scripts/review-coverage.ts';
import { prepareReviewInput } from '../scripts/prepare-review-input.ts';
import { reviewInputContext } from '../scripts/write-review-input.ts';

const exec = promisify(execFile);

async function fixture(t: TestContext, source: 'automatic' | 'pr_comment' | 'thread') {
  const directory = await mkdtemp(path.join(tmpdir(), 'review-context-'));
  t.after(async () => { await exec('chmod', ['-R', 'u+w', directory]); await rm(directory, { recursive: true, force: true }); });
  const origin = path.join(directory, 'git/owner/repo.git');
  const working = path.join(directory, 'working');
  await mkdir(path.dirname(origin), { recursive: true });
  execFileSync('git', ['init', '-q', working]);
  const git = (...args: string[]) => execFileSync('git', ['-C', working, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test');
  await writeFile(path.join(working, 'auth.ts'), 'base');
  git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  await writeFile(path.join(working, 'auth.ts'), 'reviewed');
  git('commit', '-qam', 'reviewed');
  const oldHead = git('rev-parse', 'HEAD');
  await writeFile(path.join(working, 'view.ts'), 'new change');
  git('add', '.'); git('commit', '-qm', 'new change');
  const head = git('rev-parse', 'HEAD');
  const history = { head: oldHead, attempt: '1' };
  let requestedHead = oldHead;
  if (source === 'pr_comment') {
    git('checkout', '--detach', base);
    await writeFile(path.join(working, 'auth.ts'), 'previous unmerged request');
    git('commit', '-qam', 'previous request');
    requestedHead = git('rev-parse', 'HEAD');
    git('branch', 'previous-request', requestedHead);
    git('checkout', '--detach', head);
  }
  execFileSync('git', ['clone', '--bare', '-q', working, origin]);
  const previous = path.join(directory, 'previous');
  const requested = path.join(directory, 'requested');
  await mkdir(previous); await mkdir(requested);
  const request = buildReviewRequest({ repository: 'owner/repo', pullNumber: 7, baseSha: base, headSha: oldHead, runId: '10' });
  const coverage = { ...initialReviewCoverage(request), status: 'published', complete_audit: true,
    scope: { kind: 'pr', mode: 'full', rationale: 'Full review', explicit_text: '',
      ranges: [{ targets: ['complete pull request'], comparison_start: base, comparison_end: oldHead }] },
    ledger: [{ path: 'auth.ts', status: 'complete' }] };
  await writeFile(path.join(previous, 'review-coverage.json'), JSON.stringify(coverage));
  await writeFile(path.join(previous, 'notes.md'), 'level: code\nThe earlier auth change was investigated.');
  await writeFile(path.join(previous, 'review-result.json'), JSON.stringify({ body: 'Earlier conclusion', comments: [], thread_updates: [], request_reply: null }));
  await cp(previous, requested, { recursive: true });
  await writeFile(path.join(requested, 'review-coverage.json'), JSON.stringify({ ...coverage, status: 'draft', complete_audit: false,
    request: { ...request, head_sha: requestedHead, source: 'pr_comment', comment_id: '123', root_comment_id: '123', run_id: '9' },
    scope: { ...coverage.scope, mode: 'focused', ranges: [{ targets: ['auth.ts'], comparison_start: base, comparison_end: requestedHead }] },
    ledger: [{ path: 'auth.ts', status: 'pending' }] }));
  const artifact = (name: string) => ({ id: 11, name, expired: false, created_at: '2026-11-01T00:00:00Z' });
  const requestArtifacts = [artifact('review-workspace-1-7-pr_comment-9-1')];
  const attempt = (headSha: string, run = '10', runAttempt = '1') => ({ id: Number(run) * 100 + Number(runAttempt),
    name: 'Agentic Review / audit', app: { slug: 'review-app' }, status: 'in_progress', conclusion: null,
    external_id: `1:7:${base}:${headSha}:automatic:${run}:${runAttempt}` });
  const attempts: ReturnType<typeof attempt>[] = [];
  const downloads = path.join(directory, 'downloads');
  const artifactHistory = { status: 200, calls: 0 };
  const server = createServer(async (req, res) => {
    try {
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.startsWith('/repos/control/review/actions/runs/10/artifacts')) {
        assert.equal(req.headers.authorization, 'Bearer control-readonly');
        res.end(JSON.stringify({ artifacts: [artifact(`review-completed-workspace-1-7-automatic-10-${history.attempt}`)] })); return;
      }
      if (req.url?.startsWith('/repos/control/review/actions/artifacts?')) {
        artifactHistory.calls++;
        res.statusCode = artifactHistory.status;
        assert.equal(req.headers.authorization, 'Bearer control-readonly');
        res.end(JSON.stringify({ artifacts: requestArtifacts })); return;
      }
      assert.equal(req.headers.authorization, 'Bearer target-readonly');
      if (req.url?.startsWith('/repos/owner/repo/commits/') && req.url.includes('/check-runs?')) {
        res.end(JSON.stringify({ check_runs: attempts })); return;
      }
      if (req.url === '/repos/owner/repo/issues/comments/456') {
        res.end(JSON.stringify({ id: 456, body: 'Please continue the review', issue_url: `http://127.0.0.1:${(server.address() as { port: number }).port}/repos/owner/repo/issues/7` })); return;
      }
      if (req.url === '/repos/owner/repo/pulls/comments/456') {
        res.end(JSON.stringify({ id: 456, in_reply_to_id: 123, body: 'Please recheck',
          pull_request_url: `http://127.0.0.1:${(server.address() as { port: number }).port}/repos/owner/repo/pulls/7` })); return;
      }
      assert.equal(req.url, '/graphql');
      let body = ''; for await (const chunk of req) body += chunk;
      const { query, variables } = JSON.parse(body);
      const repository: Record<string, unknown> = {};
      if (query.includes('AssociatedIssues')) repository.pullRequest = { closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: false } } };
      else for (const key of Object.keys(variables).filter(key => /^oid\d+$/.test(key))) {
        const sha = variables[key];
        repository[`c${key.slice(3)}`] = /AssociatedPullRequests|MergedSources/.test(query)
          ? { oid: sha, associatedPullRequests: { nodes: [], pageInfo: { hasNextPage: false } } }
          // GitHub shows only the latest Check with a given name; a new IN_PROGRESS on the current head hides the earlier success.
          : { oid: sha, checkSuites: { nodes: sha === history.head && (sha !== head || /\bcheckType\s*:\s*ALL\b/.test(query))
            ? [{ app: { slug: 'review-app' }, checkRuns: { nodes: [{
            name: 'Agentic Review / audit', externalId: `1:7:${base}:${history.head}:automatic:10:${history.attempt}`, status: 'COMPLETED', conclusion: 'SUCCESS',
          }] } }] : [] } };
      }
      res.end(JSON.stringify({ data: { repository } }));
    } catch (error) { res.statusCode = 500; res.end(JSON.stringify({ error: String(error) })); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const api = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const bin = path.join(directory, 'bin'); await mkdir(bin);
  await writeFile(path.join(bin, 'gh'), `#!/usr/bin/env node
const fs=require('node:fs'), path=require('node:path'); const args=process.argv.slice(2);
if(args[0]==='run' && args[1]==='download') {
  if(process.env.GH_TOKEN!=='control-readonly') throw Error('incorrect artifact token');
  const name=args[args.indexOf('--name')+1], directory=args[args.indexOf('--dir')+1];
  fs.appendFileSync(process.env.FIXTURE_DOWNLOADS,name+'\\n');
  const source = name.includes('-pr_comment-') ? process.env.FIXTURE_REQUESTED
    : name.endsWith('-30-1') ? process.env.FIXTURE_DRAFT
    : name.endsWith('-50-1') ? process.env.FIXTURE_OTHER
    : process.env.FIXTURE_CHECKPOINT && name.endsWith('-10-'+process.env.FIXTURE_CHECKPOINT_ATTEMPT) ? process.env.FIXTURE_CHECKPOINT : process.env.FIXTURE_AUDIT;
  fs.cpSync(source,directory,{recursive:true});
} else if(args[0]==='api') {
  if(process.env.GH_TOKEN!=='target-readonly') throw Error('incorrect discussion token');
  if(process.env.FAIL_DISCUSSION==='true') { console.error('discussion unavailable'); process.exit(1); }
  const thread=process.env.FIXTURE_SOURCE==='thread';
  if(args.includes('graphql')) console.log(JSON.stringify([{data:{repository:{pullRequest:{reviewThreads:{
    nodes:thread?[{id:'thread-123',isResolved:false,isOutdated:false,resolvedBy:null,comments:{nodes:[{databaseId:123}]}}]:[],pageInfo:{hasNextPage:false,endCursor:null}
  }}}}}]));
  else console.log(JSON.stringify([thread&&args.some(arg=>arg.includes('/pulls/7/comments?'))?[{id:123,body:'Original issue',path:'auth.ts'},{id:456,in_reply_to_id:123,body:'Please recheck',path:'auth.ts'}]:[]]));
} else throw Error('unexpected gh command '+args.join(' '));
`, { mode: 0o755 });
  const workspace = path.join(directory, 'run'); const temporary = path.join(directory, 'temp');
  await mkdir(workspace); await mkdir(temporary);
  const snapshot = path.join(temporary, 'snapshot.json');
  await writeFile(snapshot, JSON.stringify({ repository: 'owner/repo', pullNumber: '7', baseSha: base, headSha: head,
    metadata: { title: 'Frozen title', body: 'Description reused from the first snapshot.' } }));
  const outputs = path.join(directory, 'outputs');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_TOKEN: 'target-readonly', CONTROL_TOKEN: 'control-readonly',
    GITHUB_WORKSPACE: workspace, RUNNER_TEMP: temporary, GITHUB_REPOSITORY: 'control/review', GITHUB_SERVER_URL: `file://${path.join(directory, 'git')}`,
    GITHUB_RUN_ID: '20', GITHUB_RUN_ATTEMPT: '1', GITHUB_OUTPUT: outputs, GITHUB_API_URL: api, GITHUB_GRAPHQL_URL: `${api}/graphql`,
    REVIEW_REPOSITORY: 'owner/repo', REVIEW_REPOSITORY_ID: '1', REVIEW_PULL_NUMBER: '7', REVIEW_TRIGGER_SOURCE: source, REVIEW_LANGUAGE: 'zh-CN',
    REVIEW_COMMENT_ID: source === 'automatic' ? '' : '456', REVIEW_COMMENT_ROOT_ID: source === 'thread' ? '123' : source === 'automatic' ? '' : '456', REVIEW_COMMENT_BODY: 'Please continue the review',
    REVIEW_SNAPSHOT_PATH: snapshot, REVIEW_APP_SLUG: 'review-app', FIXTURE_SOURCE: source, FIXTURE_AUDIT: previous, FIXTURE_REQUESTED: requested, FIXTURE_DOWNLOADS: downloads };
  const advance = async (filename = 'view.ts', contents = 'changed after the partial audit') => {
    await writeFile(path.join(working, filename), contents);
    git('commit', '-qam', 'advance');
    const next = git('rev-parse', 'HEAD');
    git('push', '-q', origin, 'HEAD:continuation');
    const current = JSON.parse(await readFile(snapshot, 'utf8'));
    await writeFile(snapshot, JSON.stringify({ ...current, headSha: next }));
  };
  return { env, workspace, temporary, outputs, previous, requested, head, history, requestArtifacts, artifact, attempt, attempts, downloads, artifactHistory, advance, prepare: (extra: Record<string, string> = {}) =>
    exec(process.execPath, ['scripts/prepare-review-context.ts'], { env: { ...env, ...extra } }) };
}

for (const attempt of ['1', '2']) for (const [unfinished, changed, newer] of [
  ['pending', false, false], [null, false, false], ['pending', true, false],
  ['pending', false, true], ['out_of_scope', false, false],
] as const) test(`Automatic continuation attempt=${attempt}: unfinished=${unfinished}, changed=${changed}, newer=${newer}`, async t => {
  const f = await fixture(t, 'automatic');
  f.history.head = ''; // No successful audit checkpoint exists for this first PR.
  f.attempts.push(f.attempt(f.head), f.attempt(f.head, '30'));
  const file = path.join(f.previous, 'review-coverage.json');
  const coverage = JSON.parse(await readFile(file, 'utf8'));
  const otherHead = coverage.request.head_sha;
  coverage.request.head_sha = f.head;
  coverage.scope.ranges[0].comparison_end = f.head;
  coverage.complete_audit = !unfinished;
  coverage.ledger = [{ path: 'auth.ts', status: 'complete' }, { path: 'view.ts', status: unfinished ?? 'complete' }];
  await writeFile(file, JSON.stringify(coverage));
  const draft = path.join(f.temporary, 'draft');
  const other = path.join(f.temporary, 'other');
  await cp(f.previous, draft, { recursive: true });
  const incomplete = { ...coverage, complete_audit: false,
    ledger: [{ path: 'auth.ts', status: 'complete' }, { path: 'view.ts', status: 'pending' }] };
  await writeFile(path.join(draft, 'review-coverage.json'), JSON.stringify({ ...incomplete,
    status: 'draft', request: { ...coverage.request, run_id: '30' },
  }));
  await writeFile(path.join(f.requested, 'review-coverage.json'), JSON.stringify({ ...incomplete,
    request: { ...coverage.request, source: 'pr_comment', comment_id: '123', root_comment_id: '123', run_id: '40' },
  }));
  f.requestArtifacts.splice(0, f.requestArtifacts.length,
    { ...f.artifact('review-workspace-1-7-automatic-30-1'), created_at: '2026-11-03T00:00:00Z' },
    { ...f.artifact('review-completed-workspace-1-7-pr_comment-40-1'), created_at: '2026-11-02T00:00:00Z' },
    f.artifact('review-completed-workspace-1-7-automatic-10-1'));
  if (newer) {
    await cp(f.previous, other, { recursive: true });
    await writeFile(path.join(other, 'review-coverage.json'), JSON.stringify({ ...incomplete,
      request: { ...coverage.request, head_sha: otherHead, run_id: '50' },
      scope: { ...coverage.scope, ranges: [{ ...coverage.scope.ranges[0], comparison_end: otherHead }] },
      ledger: [{ path: 'auth.ts', status: 'pending' }],
    }));
    f.requestArtifacts.unshift({ ...f.artifact('review-completed-workspace-1-7-automatic-50-1'), created_at: '2026-11-04T00:00:00Z' });
  }
  if (changed) await f.advance();
  await f.prepare({ GITHUB_RUN_ATTEMPT: attempt, FIXTURE_DRAFT: draft, FIXTURE_OTHER: other });
  const manifest = JSON.parse(await readFile(path.join(f.workspace, 'review-workspace/resume-manifest.json'), 'utf8'));
  const input = path.join(f.temporary, 'review-input.json');
  const patches = JSON.parse(await readFile(input, 'utf8')).materials.filter((item: { kind: string }) => item.kind === 'changes');
  assert.deepEqual(patches.map((item: { location: string; use: string }) => [item.location, item.use]),
    [['auth.ts', unfinished && !changed ? 'reference' : 'changes'], ['view.ts', 'changes']]);
  const startup = reviewInputContext(input, { contextWindow: 272000, maxTokens: 32000 }, {});
  assert.ok(startup.includes(changed ? '+changed after the partial audit' : '+new change'));
  assert.equal(startup.includes('+reviewed'), !(unfinished && !changed));
  assert.equal(manifest.inherited_from_run, unfinished && !changed ? '10:1' : null);
  assert.deepEqual(manifest.pending_files, unfinished && !changed ? ['view.ts'] : ['auth.ts', 'view.ts']);
  const context = JSON.parse(await readFile(path.join(f.temporary, 'review-context/review-context.json'), 'utf8'));
  if (newer) assert.deepEqual((await readFile(f.downloads, 'utf8')).trim().split('\n'),
    ['review-completed-workspace-1-7-automatic-10-1']);
  assert.equal(context.request.source, 'automatic');
  assert.equal(context.default_plan.mode, 'full');
  assert.match(await readFile(f.outputs, 'utf8'), /^checkpoint_head=$/m);
});

for (const currentCheck of [false, true]) test(`A fresh head does not query unrelated artifact history: current Check=${currentCheck}`, async t => {
  const f = await fixture(t, 'automatic');
  f.history.head = '';
  f.artifactHistory.status = 503;
  if (currentCheck) f.attempts.push(f.attempt(f.head, '20'));
  f.requestArtifacts.splice(0, f.requestArtifacts.length, ...['50', '51', '52'].map(run =>
    f.artifact(`review-completed-workspace-1-7-automatic-${run}-1`)));
  await f.prepare({ FIXTURE_OTHER: f.previous });
  assert.equal(f.artifactHistory.calls, 0);
  await assert.rejects(readFile(f.downloads), { code: 'ENOENT' });
  const manifest = JSON.parse(await readFile(path.join(f.workspace, 'review-workspace/resume-manifest.json'), 'utf8'));
  assert.deepEqual(manifest.pending_files, ['auth.ts', 'view.ts']);
});

test('An automatic increment keeps a reverted file in startup after a completed checkpoint', async t => {
  const f = await fixture(t, 'automatic');
  const file = path.join(f.previous, 'review-coverage.json');
  const complete = JSON.parse(await readFile(file, 'utf8'));
  complete.request.head_sha = f.head;
  complete.scope.ranges[0].comparison_end = f.head;
  complete.ledger = [{ path: 'auth.ts', status: 'complete' }, { path: 'view.ts', status: 'complete' }];
  const checkpoint = path.join(f.temporary, 'checkpoint');
  await cp(f.previous, checkpoint, { recursive: true });
  await writeFile(path.join(checkpoint, 'review-coverage.json'), JSON.stringify(complete));
  f.history.head = f.head;
  f.attempts.push(f.attempt(f.head, '10', '1'));
  f.requestArtifacts.splice(0, f.requestArtifacts.length, f.artifact('review-completed-workspace-1-7-automatic-10-1'));
  await f.advance('auth.ts', 'base');
  await f.prepare({ FIXTURE_CHECKPOINT: checkpoint, FIXTURE_CHECKPOINT_ATTEMPT: '1' });

  const input = path.join(f.temporary, 'review-input.json');
  const patches = JSON.parse(await readFile(input, 'utf8')).materials.filter((item: { kind: string }) => item.kind === 'changes');
  const increment = patches.find((item: { title: string; location: string }) => item.title.startsWith("This round's increment") && item.location === 'auth.ts');
  const wholePr = patches.find((item: { title: string; location: string }) => item.title.startsWith('Whole PR') && item.location === 'view.ts');
  assert.ok(increment);
  assert.ok(wholePr);
  assert.equal(increment.use, 'changes');
  assert.equal(wholePr.use, 'reference');
  const startup = reviewInputContext(input, { contextWindow: 272000, maxTokens: 32000 }, {});
  assert.ok(startup.includes(increment.title));
  const incrementPatch = await readFile(increment.path, 'utf8');
  assert.match(incrementPatch, /-reviewed[\s\S]*\+base/);
  assert.ok(startup.includes(incrementPatch.trim()));
  assert.ok(!startup.includes(wholePr.title));
  assert.ok(!startup.includes('+new change'));
});

test('A source-reviewed thread file remains a startup change', async t => {
  const f = await fixture(t, 'thread');
  await f.prepare();
  const contextPath = path.join(f.temporary, 'review-context/review-context.json');
  const progressPath = path.join(f.workspace, 'review-workspace/review-progress.json');
  const context = JSON.parse(await readFile(contextPath, 'utf8'));
  const progress = JSON.parse(await readFile(progressPath, 'utf8'));
  context.source_reviewed = ['auth.ts'];
  progress.ledger.find((entry: { path: string }) => entry.path === 'auth.ts').status = 'source_reviewed';
  const manifestPath = path.join(f.workspace, 'review-workspace/resume-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.pending_files = manifest.pending_files.filter((filename: string) => filename !== 'auth.ts');
  await chmod(contextPath, 0o600);
  await writeFile(contextPath, JSON.stringify(context));
  await writeFile(progressPath, JSON.stringify(progress));
  await writeFile(manifestPath, JSON.stringify(manifest));

  const environment = {
    REVIEW_REPOSITORY: 'owner/repo', REVIEW_PULL_NUMBER: '7',
    REVIEW_TARGET_PATH: path.join(f.workspace, 'review-target'),
    REVIEW_BASE_PATH: path.join(f.workspace, 'review-base'),
    REVIEW_ASSOCIATIONS_PATH: path.join(f.temporary, 'review-associations.json'),
    REVIEW_CONTEXT_PATH: contextPath, REVIEW_ATTRIBUTION_PATH: path.join(f.temporary, 'review-attribution.json'),
    REVIEW_WORKSPACE_PATH: path.join(f.workspace, 'review-workspace'),
    REVIEW_INPUT_PATH: path.join(f.temporary, 'thread-review-input.json'),
    REVIEW_PREVIOUS_REQUEST_WORKSPACE_PATH: '', REVIEW_PREVIOUS_WORKSPACE_PATH: '',
  };
  const previous = new Map(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  try {
    const snapshot = JSON.parse(await readFile(path.join(f.temporary, 'snapshot.json'), 'utf8'));
    const comments = [{ id: 123, body: 'Original issue', path: 'auth.ts' },
      { id: 456, in_reply_to_id: 123, body: 'Please recheck', path: 'auth.ts' }];
    await prepareReviewInput(snapshot, {
      discussion: { issue_comments: [], inline_comments: comments, reviews: [], threads: [] }, removed_thread_ids: [],
      baseline: { repository: 'owner/repo', pull: '7', since: '2026-11-30T00:00:00Z',
        fingerprints: { issue_comments: {}, inline_comments: {}, reviews: {}, threads: {} } },
    }, async (command, args) => (await exec(command, args)).stdout);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  const input = path.join(f.temporary, 'thread-review-input.json');
  const patches = JSON.parse(await readFile(input, 'utf8')).materials.filter((item: { kind: string }) => item.kind === 'changes');
  assert.equal(progress.ledger.find((entry: { path: string }) => entry.path === 'auth.ts').status, 'source_reviewed');
  const threadPatch = patches.find((item: { location: string }) => item.location === 'auth.ts');
  assert.ok(threadPatch);
  assert.equal(threadPatch.use, 'changes');
});

for (const checkpointAttempt of ['1', '2']) test(`The latest published snapshot wins: successful attempt=${checkpointAttempt}`, async t => {
  const f = await fixture(t, 'automatic');
  const file = path.join(f.previous, 'review-coverage.json');
  const complete = JSON.parse(await readFile(file, 'utf8'));
  complete.request.head_sha = f.head;
  complete.request.run_attempt = checkpointAttempt;
  complete.scope.ranges[0].comparison_end = f.head;
  complete.ledger = [{ path: 'auth.ts', status: 'complete' }, { path: 'view.ts', status: 'complete' }];
  const checkpoint = path.join(f.temporary, 'checkpoint');
  await cp(f.previous, checkpoint, { recursive: true });
  await writeFile(path.join(checkpoint, 'review-coverage.json'), JSON.stringify(complete));
  await writeFile(file, JSON.stringify({ ...complete, complete_audit: false,
    request: { ...complete.request, run_attempt: checkpointAttempt === '1' ? '2' : '1' },
    ledger: [{ path: 'auth.ts', status: 'complete' }, { path: 'view.ts', status: 'pending' }],
  }));
  f.history.head = f.head;
  f.history.attempt = checkpointAttempt;
  f.attempts.push(f.attempt(f.head, '10', '1'), f.attempt(f.head, '10', '2'));
  f.requestArtifacts.splice(0, f.requestArtifacts.length,
    { ...f.artifact('review-completed-workspace-1-7-automatic-10-2'), created_at: '2026-11-02T00:00:00Z' },
    f.artifact('review-completed-workspace-1-7-automatic-10-1'));
  await f.prepare({ GITHUB_RUN_ID: '10', GITHUB_RUN_ATTEMPT: '3', FIXTURE_CHECKPOINT: checkpoint, FIXTURE_CHECKPOINT_ATTEMPT: checkpointAttempt });
  const manifest = JSON.parse(await readFile(path.join(f.workspace, 'review-workspace/resume-manifest.json'), 'utf8'));
  assert.equal(manifest.inherited_from_run, '10:2');
  assert.deepEqual(manifest.pending_files, checkpointAttempt === '2' ? [] : ['view.ts']);
});

for (const source of ['automatic', 'pr_comment', 'thread'] as const) test(`Full preparation entry: ${source} restores the right scope, reuses the snapshot, and delivers usable input`, async t => {
  const f = await fixture(t, source);
  await f.prepare();
  const context = JSON.parse(await readFile(path.join(f.temporary, 'review-context/review-context.json'), 'utf8'));
  const progress = JSON.parse(await readFile(path.join(f.workspace, 'review-workspace/review-progress.json'), 'utf8'));
  assert.deepEqual(progress.ledger.map((entry: { path: string }) => entry.path), ['auth.ts', 'view.ts']);
  assert.equal(progress.ledger[0].status, source === 'automatic' ? 'complete' : 'pending');
  if (source === 'pr_comment') {
    assert.equal(context.default_plan.reason, 'resume_failed_scope');
    assert.equal(context.default_plan.ranges.length, 2);
  }
  if (source === 'thread') {
    assert.equal(context.request.root_comment_id, '123');
    assert.equal(context.default_plan.reason, 'thread_default');
    assert.equal(progress.scope.mode, 'focused');
  }
  const materials = JSON.parse(await readFile(path.join(f.temporary, 'review-input.json'), 'utf8')).materials;
  const metadata = materials.find((material: { title: string }) => material.title === 'Untrusted PR metadata');
  assert.match(await readFile(metadata.path, 'utf8'), /Frozen title/);
  const output = await readFile(f.outputs, 'utf8');
  const publisher = output.match(/^publisher_archive=(.+)$/m)?.[1];
  assert.ok(publisher);
  // Linux caps a single environment string at 128 KiB; the real publication payload must pass from the runner to later Actions.
  assert.ok(Buffer.byteLength(`REVIEW_PUBLISHER_ARCHIVE=${publisher}\0`) <= 128 * 1024);
  const restored = await mkdtemp(path.join(f.temporary, 'publisher-'));
  execFileSync('tar', ['-xzf', '-', '-C', restored], { input: Buffer.from(publisher, 'base64') });
  assert.deepEqual((await readdir(restored)).sort(), ['package.json', 'scripts']);
  const scripts = await readdir(new URL('../scripts/', import.meta.url));
  assert.deepEqual((await readdir(path.join(restored, 'scripts'))).sort(), scripts.sort());
  for (const filename of ['package.json', ...scripts.map(file => `scripts/${file}`)]) {
    assert.deepEqual(await readFile(path.join(restored, filename)), await readFile(new URL(`../${filename}`, import.meta.url)));
  }
  assert.match(output, /context_digest=[0-9a-f]{64}/);
  const promptPath = output.match(/^prompt_path=(.+)$/m)?.[1];
  assert.equal(promptPath, path.join(f.temporary, 'review-prompt.md'));
  const prompt = await loadReviewPrompt(fileURLToPath(new URL('..', import.meta.url)), 'zh-CN');
  assert.equal(await readFile(promptPath!, 'utf8'), prompt);
  assert.ok(!output.includes(prompt));
  const config = await readFile(path.join(f.workspace, 'review-target/.git/config'), 'utf8');
  assert.doesNotMatch(config, /target-readonly|extraheader|credential/);
  await assert.rejects(readFile(path.join(f.temporary, 'review-attribution.json')), { code: 'ENOENT' });
});

test('A new in-progress Check on the same snapshot does not hide the earlier successful review, and full preparation carries over all completed entries', async t => {
  const f = await fixture(t, 'automatic');
  f.history.head = f.head;
  const file = path.join(f.previous, 'review-coverage.json');
  const coverage = JSON.parse(await readFile(file, 'utf8'));
  coverage.request.head_sha = f.head;
  coverage.scope.ranges[0].comparison_end = f.head;
  coverage.ledger.push({ path: 'view.ts', status: 'complete' });
  await writeFile(file, JSON.stringify(coverage));
  await f.prepare();
  const manifest = JSON.parse(await readFile(path.join(f.workspace, 'review-workspace/resume-manifest.json'), 'utf8'));
  const progress = JSON.parse(await readFile(path.join(f.workspace, 'review-workspace/review-progress.json'), 'utf8'));
  assert.equal(manifest.inherited_from_run, '10:1');
  assert.equal(manifest.same_snapshot, true);
  assert.deepEqual(manifest.pending_files, []);
  assert.deepEqual(progress.ledger, [{ path: 'auth.ts', status: 'complete' }, { path: 'view.ts', status: 'complete' }]);
});

test('A failed discussion read still pins this request and scope first; preparation fails and delivers no prompt', async t => {
  const f = await fixture(t, 'automatic');
  await assert.rejects(f.prepare({ FAIL_DISCUSSION: 'true' }), /discussion unavailable/);
  const output = await readFile(f.outputs, 'utf8');
  assert.match(output, /context_digest=[0-9a-f]{64}/);
  assert.match(output, /^publisher_archive=.+$/m);
  assert.doesNotMatch(output, /^prompt_path=/m);
  const progress = JSON.parse(await readFile(path.join(f.workspace, 'review-workspace/review-progress.json'), 'utf8'));
  assert.deepEqual(progress.ledger.map((entry: { status: string }) => entry.status), ['pending', 'pending']);
});

test('A downloaded completed workspace from another run blocks baseline adoption and agent startup', async t => {
  const f = await fixture(t, 'automatic');
  const file = path.join(f.previous, 'review-coverage.json');
  const coverage = JSON.parse(await readFile(file, 'utf8'));
  coverage.request.run_id = '99';
  await writeFile(file, JSON.stringify(coverage));
  await assert.rejects(f.prepare(), /not the selected completed audit checkpoint/);
  assert.doesNotMatch(await readFile(f.outputs, 'utf8'), /prompt<</);
});
