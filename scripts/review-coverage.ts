import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { safeDiffOptions } from './git.ts';
import { isRecord, repositoryPattern, reviewSources, shaPattern, type ReviewSource } from './review-protocol.ts';

// Single authority for central review request identity, scope planning and validation,
// file coverage ledger invariants, trusted context sealing, and atomic workspace persistence.

export const reviewScopeModes = ['full', 'incremental', 'focused'] as const;
export type ReviewScopeMode = (typeof reviewScopeModes)[number];

export type ReviewRequest = {
  version: 1;
  source: ReviewSource;
  comment_id: string | null;
  root_comment_id: string | null;
  text: string;
  repository: string;
  pull_number: number;
  base_sha: string;
  head_sha: string;
  comparison_start: string;
  requested_at: string;
  run_id: string;
  run_attempt: string;
};

export type ReviewRange = {
  targets: string[];
  comparison_start: string;
  comparison_end: string;
};

export type ReviewScope = {
  kind: 'pr' | 'thread';
  mode: ReviewScopeMode;
  rationale: string;
  explicit_text: string;
  ranges: ReviewRange[];
};

export type ReviewScopeDecision = Omit<ReviewScope, 'kind'>;
export type CoverageEntry = { path: string; status: 'pending' | 'complete' | 'out_of_scope' | 'source_reviewed' };

export type DefaultReviewPlan = {
  kind: 'pr' | 'thread';
  mode: ReviewScopeMode;
  ranges: ReviewRange[];
  inherited_from_run: string | null;
  reason: 'thread_default' | 'no_history' | 'reopen_unchanged_scope' | 'resume_failed_scope' | 'continue_published_scope';
  previous_status: ReviewCoverage['status'] | null;
};

export type ReviewCoverage = {
  request: ReviewRequest;
  scope?: ReviewScope;
  default_plan?: DefaultReviewPlan;
  status: 'requested' | 'draft' | 'published' | 'failed';
  ledger: CoverageEntry[];
  complete_audit: boolean;
  updated_at: string;
};

// The agent submits only judgments and progress; request identity and the default plan are sealed separately by preparation.
export type ReviewContext = Pick<ReviewCoverage, 'request' | 'default_plan'> & { source_reviewed: string[] };
export type ReviewProgress = { scope?: ReviewScopeDecision; ledger: CoverageEntry[] };

const relativePath = (value: string) =>
  value.length > 0 && !path.posix.isAbsolute(value) && !value.split('/').some((part) => part === '..' || part === '.');

async function writeJsonAtomic(file: string, value: unknown, label: string): Promise<void> {
  if (!path.isAbsolute(file)) throw new Error(`${label} path must be absolute`);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export function buildReviewRequest(input: {
  source?: string;
  commentId?: string;
  rootCommentId?: string;
  text?: string;
  repository: string;
  pullNumber: number;
  baseSha: string;
  headSha: string;
  comparisonStart?: string;
  runId: string;
  runAttempt?: string;
  now?: string;
}): ReviewRequest {
  const source: ReviewSource = input.source === 'thread' || input.source === 'pr_comment' ? input.source : 'automatic';
  if (!repositoryPattern.test(input.repository)) throw new Error('Invalid review repository');
  if (!Number.isInteger(input.pullNumber) || input.pullNumber < 1) throw new Error('Invalid review pull number');
  for (const value of [input.baseSha, input.headSha]) if (!shaPattern.test(value)) throw new Error('Invalid review snapshot');
  const comparisonStart = input.comparisonStart ?? input.baseSha;
  if (!shaPattern.test(comparisonStart)) throw new Error('Invalid review comparison start');
  if (!input.runId || !/^[A-Za-z0-9._-]+$/.test(input.runId)) throw new Error('Invalid review run identity');
  const runAttempt = input.runAttempt ?? '1';
  if (!/^[0-9]+$/.test(runAttempt) || Number(runAttempt) < 1) throw new Error('Invalid review run attempt');
  return {
    version: 1,
    source,
    comment_id: input.commentId || null,
    root_comment_id: input.rootCommentId || null,
    text: input.text ?? '',
    repository: input.repository,
    pull_number: input.pullNumber,
    base_sha: input.baseSha,
    head_sha: input.headSha,
    comparison_start: comparisonStart,
    requested_at: input.now ?? new Date().toISOString(),
    run_id: input.runId,
    run_attempt: runAttempt,
  };
}

export function persistReviewCoverage(file: string, coverage: ReviewCoverage): Promise<void> {
  return writeJsonAtomic(file, coverage, 'Review coverage');
}

export function persistReviewProgress(file: string, progress: ReviewProgress): Promise<void> {
  return writeJsonAtomic(file, progress, 'Review progress');
}

export function initialReviewCoverage(request: ReviewRequest): ReviewCoverage {
  return { request, status: 'requested', ledger: [], complete_audit: false, updated_at: request.requested_at };
}

export function inventoryDigest(files: string[]): string {
  return createHash('sha256').update(JSON.stringify([...files].sort())).digest('hex');
}

export function comparisonUsable(targetPath: string, start: string, end: string): boolean {
  if (!shaPattern.test(start) || !shaPattern.test(end)) return false;
  for (const commit of [start, end]) {
    if (spawnSync('git', ['-C', targetPath, 'cat-file', '-e', `${commit}^{commit}`]).status !== 0) return false;
  }
  return spawnSync('git', ['-C', targetPath, 'merge-base', '--is-ancestor', start, end]).status === 0;
}

export function prepareDefaultReviewPlan(
  request: ReviewRequest,
  previous: ReviewCoverage | null,
  usable: (start: string, end: string) => boolean,
): DefaultReviewPlan {
  const range = (targets: string[], start = request.comparison_start): ReviewRange => ({
    targets, comparison_start: start, comparison_end: request.head_sha,
  });
  if (request.source === 'thread') return {
    kind: 'thread', mode: 'focused', ranges: [range(['current thread and direct impact'])],
    inherited_from_run: null, reason: 'thread_default', previous_status: null,
  };
  const full: DefaultReviewPlan = {
    kind: 'pr', mode: 'full', ranges: [range(['complete pull request'])],
    inherited_from_run: null, reason: 'no_history', previous_status: null,
  };
  if (request.source === 'automatic') return full;
  // When a run failed before recording its actual scope, the default plan itself remains an unfinished obligation.
  const scope = previous?.scope ?? previous?.default_plan;
  if (!previous || !scope || scope.kind !== 'pr' || previous.request.repository !== request.repository
    || previous.request.pull_number !== request.pull_number) return full;
  if (scope.ranges.some((item) => !usable(item.comparison_start, item.comparison_end))) {
    throw new Error('Previous review comparison is unavailable');
  }
  const inherited = `${previous.request.run_id}:${previous.request.run_attempt}`;
  if (previous.request.head_sha === request.head_sha && previous.request.base_sha === request.base_sha) return {
    kind: 'pr', mode: scope.mode, ranges: structuredClone(scope.ranges), inherited_from_run: inherited,
    reason: 'reopen_unchanged_scope', previous_status: previous.status,
  };
  // A partially published earlier scope still has unreviewed files, kept as this round's obligation like a failure.
  const failed = previous.status !== 'published' || previous.ledger.some((entry) => entry.status === 'pending');
  const incremental = previous.request.base_sha === request.base_sha && usable(previous.request.head_sha, request.head_sha);
  const current = incremental
    ? range(['all changes in comparison interval and direct impact'], previous.request.head_sha)
    : full.ranges[0];
  return {
    kind: 'pr', mode: incremental ? 'incremental' : 'full',
    ranges: [...(failed ? structuredClone(scope.ranges) : []), current],
    inherited_from_run: inherited,
    reason: failed ? 'resume_failed_scope' : 'continue_published_scope', previous_status: previous.status,
  };
}

export function validateReviewRanges(ranges: ReviewRange[]): void {
  if (!Array.isArray(ranges) || !ranges.length) throw new Error('Invalid review ranges');
  for (const item of ranges) {
    if (!item || !Array.isArray(item.targets) || !item.targets.length
      || item.targets.some((target) => typeof target !== 'string' || !target.trim())) throw new Error('Invalid review scope targets');
    if (typeof item.comparison_start !== 'string' || !shaPattern.test(item.comparison_start)
      || typeof item.comparison_end !== 'string' || !shaPattern.test(item.comparison_end)) throw new Error('Invalid review scope comparison');
  }
}

export function validateReviewScope(scope: ReviewScope, request: ReviewRequest): void {
  if (!scope || !['pr', 'thread'].includes(scope.kind)) throw new Error('Invalid review scope kind');
  if ((request.source === 'thread') !== (scope.kind === 'thread')) throw new Error('Review scope kind does not match request');
  validateReviewRanges(scope.ranges);
  if (!scope.ranges.some((item) => item.comparison_end === request.head_sha)) throw new Error('Review scope does not include current snapshot');
  if (request.source === 'automatic' && (scope.mode !== 'full' || scope.ranges.length !== 1 || scope.ranges[0].comparison_start !== request.comparison_start)) {
    throw new Error('Automatic audit requires complete PR scope');
  }
  if (!(reviewScopeModes as readonly string[]).includes(scope.mode)) throw new Error('Invalid review scope mode');
  if (typeof scope.rationale !== 'string' || !scope.rationale.trim()) throw new Error('Invalid review scope rationale');
  if (typeof scope.explicit_text !== 'string') throw new Error('Invalid explicit review scope');
}

export function validateReviewScopeDecisionFields(decision: unknown): asserts decision is ReviewScopeDecision {
  if (!isRecord(decision) || Object.keys(decision).sort().join(',') !== 'explicit_text,mode,ranges,rationale') {
    throw new Error('Invalid review scope decision fields');
  }
}

// Validates a new scope decision against the request and resets out_of_scope entries when the scope changes.
export function applyReviewScopeDecision(coverage: ReviewCoverage, decision: unknown): ReviewProgress {
  validateReviewScopeDecisionFields(decision);
  const scope: ReviewScope = { ...decision, kind: coverage.request.source === 'thread' ? 'thread' : 'pr' };
  validateReviewScope(scope, coverage.request);
  const changed = scope.mode !== coverage.scope?.mode || !isDeepStrictEqual(scope.ranges, coverage.scope?.ranges);
  const ledger = coverage.ledger.map((entry): CoverageEntry =>
    changed && entry.status === 'out_of_scope' ? { ...entry, status: 'pending' } : { ...entry });
  return { scope: decision, ledger };
}

export function assertRequestReplyMatchesSource(source: ReviewSource, requestReply: { body: string } | null): void {
  if ((source === 'thread') !== (requestReply !== null)) {
    throw new Error('Review request_reply does not match request source');
  }
}

export function reviewInventory(targetPath: string, request: ReviewRequest, plan: DefaultReviewPlan): string[] {
  // The whole PR keeps the entry for explicit widening; every history range is enumerated separately so reverts cannot cancel pending files.
  const files = new Set<string>();
  const intervals = new Set([
    `${request.comparison_start}..${request.head_sha}`,
    ...plan.ranges.map((item) => `${item.comparison_start}..${item.comparison_end}`),
  ]);
  for (const interval of intervals) {
    const diff = spawnSync(
      'git',
      ['-C', targetPath, 'diff', ...safeDiffOptions, '--no-renames', '--name-only', '-z', interval],
      { encoding: 'utf8', maxBuffer: Infinity },
    );
    if (diff.status !== 0) throw new Error('Could not enumerate review changes');
    diff.stdout.split('\0').filter(Boolean).forEach((file) => files.add(file));
  }
  return [...files].sort();
}

export function parseReviewCoverage(value: unknown): ReviewCoverage {
  if (!isRecord(value) || !isRecord(value.request)) throw new Error('Invalid review coverage');
  const r = value.request as Record<string, any>;
  if (!(reviewSources as readonly string[]).includes(r.source) || r.version !== 1
    || typeof r.text !== 'string' || typeof r.requested_at !== 'string' || !Number.isFinite(Date.parse(r.requested_at))
    || (r.source === 'automatic' ? r.comment_id !== null || r.root_comment_id !== null
      : typeof r.comment_id !== 'string' || !/^\d+$/.test(r.comment_id)
        || (r.source === 'thread' ? typeof r.root_comment_id !== 'string' || !/^\d+$/.test(r.root_comment_id) : r.root_comment_id !== r.comment_id))) {
    throw new Error('Invalid coverage request');
  }
  if (['repository', 'base_sha', 'head_sha', 'comparison_start', 'run_id', 'run_attempt'].some((field) => typeof r[field] !== 'string')) {
    throw new Error('Invalid coverage request fields');
  }
  const rebuilt = buildReviewRequest({
    source: r.source, commentId: r.comment_id, rootCommentId: r.root_comment_id, text: r.text,
    repository: r.repository, pullNumber: r.pull_number, baseSha: r.base_sha, headSha: r.head_sha,
    comparisonStart: r.comparison_start, runId: r.run_id, runAttempt: r.run_attempt, now: r.requested_at,
  });
  if (Object.keys(r).length !== Object.keys(rebuilt).length || Object.entries(rebuilt).some(([key, item]) => r[key] !== item)) {
    throw new Error('Invalid coverage request');
  }
  if (!['requested', 'draft', 'published', 'failed'].includes(value.status as string) || typeof value.complete_audit !== 'boolean'
    || typeof value.updated_at !== 'string' || !Number.isFinite(Date.parse(value.updated_at))) {
    throw new Error('Invalid coverage state');
  }
  if (value.default_plan !== undefined) {
    if (!isRecord(value.default_plan)) throw new Error('Invalid default review plan');
    const plan = value.default_plan;
    if (typeof plan.kind !== 'string' || !['pr', 'thread'].includes(plan.kind)
      || typeof plan.mode !== 'string' || !(reviewScopeModes as readonly string[]).includes(plan.mode)
      || typeof plan.reason !== 'string'
      || !['thread_default', 'no_history', 'reopen_unchanged_scope', 'resume_failed_scope', 'continue_published_scope'].includes(plan.reason)
      || (plan.previous_status !== null && (typeof plan.previous_status !== 'string' || !['requested', 'draft', 'published', 'failed'].includes(plan.previous_status)))
      || (plan.inherited_from_run !== null && (typeof plan.inherited_from_run !== 'string' || !/^[A-Za-z0-9._:-]+$/.test(plan.inherited_from_run)))) {
      throw new Error('Invalid default review plan');
    }
    validateReviewRanges(plan.ranges as ReviewRange[]);
  }
  if (value.scope !== undefined) validateReviewScope(value.scope as ReviewScope, rebuilt);
  if ((value.status === 'draft' || value.status === 'published') && !value.scope) throw new Error('Missing coverage scope');
  if (value.complete_audit && (value.status !== 'published' || r.source !== 'automatic' || (value.scope as ReviewScope | undefined)?.mode !== 'full')) {
    throw new Error('Invalid complete audit');
  }
  if (!Array.isArray(value.ledger) || value.ledger.some((entry: unknown) => !isRecord(entry) || typeof entry.path !== 'string' || !relativePath(entry.path)
    || !['pending', 'complete', 'out_of_scope', 'source_reviewed'].includes(entry.status as string))) {
    throw new Error('Invalid coverage ledger');
  }
  const ledger = value.ledger as CoverageEntry[];
  if (new Set(ledger.map((entry) => entry.path)).size !== ledger.length) throw new Error('Duplicate coverage path');
  const coverage: ReviewCoverage = {
    request: rebuilt,
    status: value.status as ReviewCoverage['status'],
    complete_audit: value.complete_audit,
    updated_at: value.updated_at,
    ledger: ledger.map((entry) => ({ path: entry.path, status: entry.status })),
  };
  if (value.scope !== undefined) coverage.scope = value.scope as ReviewScope;
  if (value.default_plan !== undefined) coverage.default_plan = value.default_plan as DefaultReviewPlan;
  return coverage;
}

// The merged history record is generated by code; model-writable files hold no request, default plan, or publication state.
export async function readReviewProgress(contextPath: string, progressPath: string): Promise<ReviewCoverage> {
  const context = JSON.parse(await readFile(contextPath, 'utf8'));
  const progress = JSON.parse(await readFile(progressPath, 'utf8'));
  return parseReviewProgress(context, progress);
}

export function parseReviewProgress(context: unknown, progress: unknown): ReviewCoverage {
  if (!isRecord(context) || !isRecord(context.request) || !isRecord(progress)
    || Object.keys(progress).some((key) => !['scope', 'ledger'].includes(key))) {
    throw new Error('Invalid review progress fields');
  }
  if (progress.scope !== undefined) validateReviewScopeDecisionFields(progress.scope);
  const scope = progress.scope === undefined ? undefined : {
    ...progress.scope,
    kind: context.request.source === 'thread' ? 'thread' : 'pr',
  };
  // Source-reviewed entries are written into context by trusted preparation; the model can neither add nor rewrite them.
  if (!Array.isArray(context.source_reviewed) || context.source_reviewed.some((file: unknown) => typeof file !== 'string')) {
    throw new Error('Invalid trusted source attribution');
  }
  const reviewed = new Set<string>(context.source_reviewed);
  if (!Array.isArray(progress.ledger) || progress.ledger.some((entry: unknown) => isRecord(entry) && (entry.status === 'source_reviewed') !== reviewed.has(entry.path as string))) {
    throw new Error('Source-reviewed entries must match the trusted attribution');
  }
  return parseReviewCoverage({
    request: context.request,
    default_plan: context.default_plan,
    scope,
    ledger: progress.ledger,
    status: progress.scope ? 'draft' : 'requested',
    complete_audit: false,
    updated_at: new Date().toISOString(),
  });
}

// Returns unfinished in-scope files; the list itself must match the trusted change list.
export function pendingCoverage(coverage: ReviewCoverage, expectedDigest: string): string[] {
  parseReviewCoverage(coverage);
  if (!coverage.scope || !['draft', 'published'].includes(coverage.status)) throw new Error('Review coverage is not ready for publication');
  if (!/^[0-9a-f]{64}$/.test(expectedDigest) || inventoryDigest(coverage.ledger.map((entry) => entry.path)) !== expectedDigest) {
    throw new Error('Coverage does not match trusted change inventory');
  }
  const scope = coverage.scope;
  return coverage.ledger
    .filter((entry) => entry.status !== 'complete' && entry.status !== 'source_reviewed' && !(entry.status === 'out_of_scope' && scope.mode !== 'full'))
    .map((entry) => entry.path);
}

export async function validateCoverageCompletion(coverage: ReviewCoverage, expectedDigest: string): Promise<void> {
  const pending = pendingCoverage(coverage, expectedDigest);
  if (pending.length) throw new Error(`Incomplete coverage: ${pending[0]}`);
}

export function validateAuditCheckpoint(
  coverage: ReviewCoverage,
  expected: { repository: string; pullNumber: number; base: string; head: string; run: string; attempt: string },
): void {
  parseReviewCoverage(coverage);
  const r = coverage.request;
  if (!coverage.complete_audit || coverage.status !== 'published' || r.repository !== expected.repository
    || r.pull_number !== expected.pullNumber || r.base_sha !== expected.base || r.head_sha !== expected.head
    || r.run_id !== expected.run || r.run_attempt !== expected.attempt) {
    throw new Error('Workspace is not the selected completed audit checkpoint');
  }
}

export async function loadPreviousRequestCoverage(options: {
  previousPath: string;
  repository: string;
  pullNumber: number;
  runId: string;
  runAttempt: string;
  source: string;
  published: boolean;
}): Promise<ReviewCoverage> {
  try {
    const parsed = parseReviewCoverage(JSON.parse(await readFile(path.join(options.previousPath, 'review-coverage.json'), 'utf8')));
    if (parsed.request.repository !== options.repository || parsed.request.pull_number !== options.pullNumber
      || parsed.request.run_id !== options.runId || parsed.request.run_attempt !== options.runAttempt
      || parsed.request.source !== options.source) {
      throw new Error('Previous coverage does not match selected artifact');
    }
    if (options.published) {
      if (parsed.status !== 'published') throw new Error('Completion artifact is not published');
      // A published workspace may hold partial conclusions within the time budget; only its structure is checked here, and the default plan carries unreviewed files.
      pendingCoverage(parsed, inventoryDigest(parsed.ledger.map((entry) => entry.path)));
      return parsed;
    }
    return { ...parsed, status: parsed.scope ? 'draft' : 'requested', complete_audit: false };
  } catch (error) {
    throw new Error(`Previous review request workspace could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Seals trusted request context (0o400, wx), initializes file progress, and optionally writes workflow step outputs.
export async function sealReviewContext(options: {
  request: ReviewRequest;
  targetPath: string;
  contextPath: string;
  progressPath: string;
  sourceReviewed: readonly string[];
  previous?: ReviewCoverage | null;
  outputPath?: string;
}): Promise<{ context: ReviewContext; coverage: ReviewCoverage; inventoryDigest: string; contextDigest: string }> {
  if (!path.isAbsolute(options.contextPath)) throw new Error('Missing review context or progress path');
  const coverage = initialReviewCoverage(options.request);
  coverage.default_plan = prepareDefaultReviewPlan(
    options.request,
    options.previous ?? null,
    (start, end) => comparisonUsable(options.targetPath, start, end),
  );
  const reviewedSet = new Set(options.sourceReviewed);
  coverage.ledger = reviewInventory(options.targetPath, options.request, coverage.default_plan)
    .map((file) => ({ path: file, status: reviewedSet.has(file) ? 'source_reviewed' : 'pending' }));
  const context: ReviewContext = {
    request: options.request,
    default_plan: coverage.default_plan,
    source_reviewed: coverage.ledger.filter((entry) => entry.status === 'source_reviewed').map((entry) => entry.path).sort(),
  };
  const contextText = `${JSON.stringify(context)}\n`;
  await mkdir(path.dirname(options.contextPath), { recursive: true, mode: 0o700 });
  await writeFile(options.contextPath, contextText, { encoding: 'utf8', mode: 0o400, flag: 'wx' });
  await persistReviewProgress(options.progressPath, {
    ledger: coverage.ledger,
    scope: {
      mode: coverage.default_plan.mode,
      ranges: coverage.default_plan.ranges,
      rationale: 'Default review plan; the agent adjusts it when an explicit request changes the scope.',
      explicit_text: '',
    },
  });
  const filesDigest = inventoryDigest(coverage.ledger.map((entry) => entry.path));
  const contextDigest = createHash('sha256').update(contextText).digest('hex');
  // The Runner saves the digest when this step ends; later agent changes to local files cannot rewrite that step output.
  if (options.outputPath) {
    await appendFile(
      options.outputPath,
      `inventory_digest=${filesDigest}\ncomparison_start=${options.request.comparison_start}\ncontext_digest=${contextDigest}\n`,
    );
  }
  return { context, coverage, inventoryDigest: filesDigest, contextDigest };
}
