import { execFile } from 'node:child_process';
import { appendFile, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { main as attributeSources, type SourceAttribution } from './attribute-review-sources.ts';
import { findAutomaticReviewAttempts, main as findCheckpoint } from './find-review-checkpoint.ts';
import { findLatestReviewWorkspace } from './find-review-request.ts';
import { gitMergeBase } from './git.ts';
import { main as prepareAssociations } from './list-review-associations.ts';
import { prepareReviewInput } from './prepare-review-input.ts';
import { checkoutReviewTarget, fetchReviewCommits, prepareReviewBase } from './prepare-review-sources.ts';
import {
  buildReviewRequest,
  inventoryDigest,
  loadPreviousRequestCoverage,
  parseReviewCoverage,
  pendingCoverage,
  sealReviewContext,
  validateAuditCheckpoint,
  validateCoverageCompletion,
} from './review-coverage.ts';
import { readDiscussion } from './refresh-review-discussion.ts';
import { validateReviewTrigger } from './validate-review-trigger.ts';
import { loadReviewPrompt } from './load-review-prompt.ts';
import { parseReviewLanguage } from './review-language.ts';
import { isMainModule, requiredEnv, workspaceArtifactName } from './review-protocol.ts';
import type { ReviewSnapshot } from './resolve-review-snapshot.ts';

const exec = promisify(execFile);
const required = requiredEnv;

export async function archiveReviewPublisher(control: string) {
  // Read the trusted preparation worktree directly so packing never triggers extra partial-clone downloads.
  const { stdout } = await exec('tar', ['-czf', '-', '-C', control, 'scripts', 'package.json'], { encoding: 'buffer' });
  return stdout.toString('base64');
}

async function downloadWorkspace(run: string, name: string, directory: string) {
  // The GitHub CLI downloads and safely extracts artifacts; central artifact reads use the workflow token, and the target read token keeps its scope.
  await exec('gh', ['run', 'download', run, '--repo', required('GITHUB_REPOSITORY'), '--name', name, '--dir', directory], {
    env: { ...process.env, GH_TOKEN: required('CONTROL_TOKEN') },
  });
}

async function restoreRequestedWorkspace(repositoryId: string, pull: string, directory: string, snapshot: ReviewSnapshot) {
  const automatic = process.env.REVIEW_TRIGGER_SOURCE === 'automatic';
  if (process.env.REVIEW_TRIGGER_SOURCE !== 'pr_comment' && !automatic) return null;
  const attempts = automatic ? await findAutomaticReviewAttempts({
    repository: snapshot.repository, repositoryId, pullNumber: pull, baseSha: snapshot.baseSha, headSha: snapshot.headSha,
    appSlug: required('REVIEW_APP_SLUG'), token: required('GH_TOKEN'), api: process.env.GITHUB_API_URL,
  }) : [];
  const currentRun = `${required('GITHUB_RUN_ID')}:${required('GITHUB_RUN_ATTEMPT')}`;
  const matching = new Set(attempts.map(({ run }) => `${run.id}:${run.attempt}`).filter(run => run !== currentRun));
  if (automatic && matching.size === 0) return null;
  let partial = false;
  const previous = await findLatestReviewWorkspace({
    repositoryId, pullNumber: pull, controlRepository: required('GITHUB_REPOSITORY'), token: required('CONTROL_TOKEN'),
    currentRun, api: process.env.GITHUB_API_URL,
    accept: async workspace => {
      if (automatic && (!workspace.published || workspace.source !== 'automatic'
        || !matching.has(`${workspace.runId}:${workspace.runAttempt}`))) return false;
      await downloadWorkspace(workspace.runId, workspaceArtifactName({
        published: workspace.published, repositoryId, pullNumber: pull,
        source: workspace.source, runId: workspace.runId, runAttempt: workspace.runAttempt,
      }), directory);
      if (!automatic) return true;
      const coverage = parseReviewCoverage(JSON.parse(await readFile(path.join(directory, 'review-coverage.json'), 'utf8')));
      if (coverage.request.base_sha === snapshot.baseSha && coverage.request.head_sha === snapshot.headSha) {
        partial = pendingCoverage(coverage, inventoryDigest(coverage.ledger.map(entry => entry.path))).length > 0;
        return true;
      }
      await rm(directory, { recursive: true });
      return false;
    },
  });
  // A newer complete publication stops older partial recovery; only a successful Check can restore it as a checkpoint.
  if (!previous || (automatic && !partial)) return null;
  await exec('chmod', ['-R', 'a-w', directory]);
  return previous;
}

async function restoreCheckpoint(repositoryId: string, pull: string, snapshot: ReviewSnapshot, directory: string) {
  const checkpoint = await findCheckpoint();
  if (!checkpoint) return null;
  await downloadWorkspace(checkpoint.runId, workspaceArtifactName({
    published: true, repositoryId, pullNumber: pull,
    source: 'automatic', runId: checkpoint.runId, runAttempt: checkpoint.runAttempt,
  }), directory);
  const coverage = parseReviewCoverage(JSON.parse(await readFile(path.join(directory, 'review-coverage.json'), 'utf8')));
  validateAuditCheckpoint(coverage, { repository: snapshot.repository, pullNumber: Number(pull), base: snapshot.baseSha,
    head: checkpoint.headSha, run: checkpoint.runId, attempt: checkpoint.runAttempt });
  await validateCoverageCompletion(coverage, inventoryDigest(coverage.ledger.map(entry => entry.path)));
  await exec('chmod', ['-R', 'a-w', directory]);
  return checkpoint;
}

export async function main() {
  const inputs = {
    repository: required('REVIEW_REPOSITORY'), repository_id: required('REVIEW_REPOSITORY_ID'),
    pull_number: required('REVIEW_PULL_NUMBER'), trigger_source: required('REVIEW_TRIGGER_SOURCE'),
    comment_id: process.env.REVIEW_COMMENT_ID ?? '', comment_root_id: process.env.REVIEW_COMMENT_ROOT_ID ?? '',
    comment_body: process.env.REVIEW_COMMENT_BODY ?? '',
  };
  const snapshot: ReviewSnapshot = JSON.parse(await readFile(required('REVIEW_SNAPSHOT_PATH'), 'utf8'));
  if (snapshot.repository !== inputs.repository || snapshot.pullNumber !== inputs.pull_number) throw new Error('PR snapshot does not match dispatch inputs');
  const workspace = required('GITHUB_WORKSPACE');
  const temporary = required('RUNNER_TEMP');
  const control = fileURLToPath(new URL('../', import.meta.url));
  // The control plane is checked out at the pinned ref and the agent has not started; the Runner saves the publisher as a step output.
  // It is delivered before the request is persisted so the publisher can still save a recoverable scope if later input preparation fails.
  await appendFile(required('GITHUB_OUTPUT'), `publisher_archive=${await archiveReviewPublisher(control)}\n`);
  const target = path.join(workspace, 'review-target');
  const base = path.join(workspace, 'review-base');
  const draft = path.join(workspace, 'review-workspace');
  const previousRequest = path.join(temporary, 'previous-request-workspace');
  const previousAudit = path.join(temporary, 'previous-review-workspace');
  Object.assign(process.env, {
    REPOSITORY: inputs.repository, REPOSITORY_ID: inputs.repository_id, PULL_NUMBER: inputs.pull_number,
    BASE_SHA: snapshot.baseSha, HEAD_SHA: snapshot.headSha,
    REVIEW_REPOSITORY: inputs.repository, REVIEW_PULL_NUMBER: inputs.pull_number,
    REVIEW_BASE_SHA: snapshot.baseSha, REVIEW_HEAD_SHA: snapshot.headSha, REVIEW_TRIGGER_SOURCE: inputs.trigger_source,
    REVIEW_TARGET_PATH: target, REVIEW_BASE_PATH: base, REVIEW_WORKSPACE_PATH: draft,
    REVIEW_ASSOCIATIONS_PATH: path.join(temporary, 'review-associations.json'),
    REVIEW_ATTRIBUTION_PATH: path.join(temporary, 'review-attribution.json'),
    REVIEW_CONTEXT_PATH: path.join(temporary, 'review-context/review-context.json'),
    REVIEW_PROGRESS_PATH: path.join(draft, 'review-progress.json'), REVIEW_INPUT_PATH: path.join(temporary, 'review-input.json'),
    REVIEW_COMMENT_ID: inputs.comment_id, REVIEW_COMMENT_ROOT_ID: inputs.comment_root_id, REVIEW_COMMENT_BODY: inputs.comment_body,
    CONTROL_REPOSITORY: required('GITHUB_REPOSITORY'),
  });
  // Discussion reads run alongside the Git download; a read failure is thrown after this request is persisted so the scope stays recoverable.
  const discussion = readDiscussion(inputs.repository!, inputs.pull_number!).then(
    value => ({ status: 'fulfilled' as const, value }), reason => ({ status: 'rejected' as const, reason }),
  );
  const [, previous] = await Promise.all([
    checkoutReviewTarget(target, `${required('GITHUB_SERVER_URL')}/${inputs.repository}.git`, snapshot.baseSha, snapshot.headSha),
    restoreRequestedWorkspace(inputs.repository_id!, inputs.pull_number!, previousRequest, snapshot),
    inputs.trigger_source === 'automatic' ? undefined : validateReviewTrigger({
      repository: inputs.repository!, pullNumber: inputs.pull_number!, source: inputs.trigger_source!,
      commentId: inputs.comment_id!, commentRootId: inputs.comment_root_id!, body: inputs.comment_body!,
      token: required('GH_TOKEN'), api: process.env.GITHUB_API_URL,
    }),
  ]);
  Object.assign(process.env, {
    REVIEW_PREVIOUS_REQUEST_WORKSPACE_PATH: previous ? previousRequest : '',
    REVIEW_PREVIOUS_RUN_ID: previous?.runId ?? '', REVIEW_PREVIOUS_RUN_ATTEMPT: previous?.runAttempt ?? '',
    REVIEW_PREVIOUS_SOURCE: previous?.source ?? '', REVIEW_PREVIOUS_PUBLISHED: String(previous?.published ?? false),
  });
  let previousCoverage = null;
  if (previous) {
    previousCoverage = await loadPreviousRequestCoverage({
      previousPath: previousRequest,
      repository: inputs.repository,
      pullNumber: Number(inputs.pull_number),
      runId: previous.runId,
      runAttempt: previous.runAttempt,
      source: previous.source,
      published: previous.published,
    });
    // An explicit request's old range may belong to another history; fetch versions per records, keeping failed scope and reverted changes.
    const ranges = previousCoverage.scope?.ranges ?? previousCoverage.default_plan?.ranges ?? [];
    await fetchReviewCommits(target, ranges.flatMap(range => [range.comparison_start, range.comparison_end]));
  }
  // Source attribution finishes before the request is persisted: it is written into trusted context, so the agent cannot rewrite source-reviewed files.
  await attributeSources();
  const attribution = JSON.parse(await readFile(process.env.REVIEW_ATTRIBUTION_PATH!, 'utf8')) as SourceAttribution;
  const comparisonStart = await gitMergeBase(target, snapshot.baseSha, snapshot.headSha);
  const request = buildReviewRequest({
    source: inputs.trigger_source,
    commentId: inputs.comment_id,
    rootCommentId: inputs.comment_root_id,
    text: inputs.comment_body,
    repository: inputs.repository,
    pullNumber: Number(inputs.pull_number),
    baseSha: snapshot.baseSha,
    headSha: snapshot.headSha,
    comparisonStart,
    runId: required('GITHUB_RUN_ID'),
    runAttempt: process.env.GITHUB_RUN_ATTEMPT,
  });
  await sealReviewContext({
    request,
    targetPath: target,
    contextPath: process.env.REVIEW_CONTEXT_PATH!,
    progressPath: process.env.REVIEW_PROGRESS_PATH!,
    sourceReviewed: attribution.reviewed,
    previous: previousCoverage,
    outputPath: required('GITHUB_OUTPUT'),
  });
  const [checkpoint] = await Promise.all([
    restoreCheckpoint(inputs.repository_id!, inputs.pull_number!, snapshot, previousAudit),
    prepareAssociations(), prepareReviewBase(target, base, snapshot.baseSha),
  ]);
  process.env.REVIEW_PREVIOUS_WORKSPACE_PATH = checkpoint ? previousAudit : '';
  process.env.REVIEW_CHECKPOINT_HEAD = checkpoint?.headSha ?? '';
  const currentDiscussion = await discussion;
  if (currentDiscussion.status === 'rejected') throw currentDiscussion.reason;
  await prepareReviewInput(snapshot, currentDiscussion.value);
  const prompt = await loadReviewPrompt(control, parseReviewLanguage(process.env.REVIEW_LANGUAGE));
  const promptPath = path.join(temporary, 'review-prompt.md');
  await writeFile(promptPath, prompt, { mode: 0o600 });
  await appendFile(required('GITHUB_OUTPUT'), [
    `previous_workspace=${checkpoint ? previousAudit : ''}`, `previous_request_workspace=${process.env.REVIEW_PREVIOUS_REQUEST_WORKSPACE_PATH}`,
    `checkpoint_head=${checkpoint?.headSha ?? ''}`, `prompt_path=${promptPath}`, '',
  ].join('\n'));
}

if (isMainModule(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
