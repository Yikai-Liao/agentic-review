import { execFile } from 'node:child_process';
import { appendFile, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { attributeReviewSources, emptyAttribution } from './attribute-review-sources.ts';
import { findAutomaticReviewAttempts, resolveReviewCheckpoint } from './find-review-checkpoint.ts';
import { findLatestReviewWorkspace } from './find-review-request.ts';
import { gitHeadCommits, gitMergeBase } from './git.ts';
import { listReviewAssociations } from './list-review-associations.ts';
import { loadReviewPrompt } from './load-review-prompt.ts';
import { prepareReviewInput } from './prepare-review-input.ts';
import { checkoutReviewTarget, fetchReviewCommits, prepareReviewBase } from './prepare-review-sources.ts';
import { readDiscussion } from './refresh-review-discussion.ts';
import type { ReviewSnapshot } from './resolve-review-snapshot.ts';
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
import { parseReviewLanguage } from './review-language.ts';
import { isMainModule, requiredEnv, workspaceArtifactName } from './review-protocol.ts';
import { validateReviewTrigger } from './validate-review-trigger.ts';

const exec = promisify(execFile);

export async function archiveReviewPublisher(control: string) {
  // Read the trusted preparation worktree directly so packing never triggers extra partial-clone downloads.
  const { stdout } = await exec('tar', ['-czf', '-', '-C', control, 'scripts', 'package.json'], { encoding: 'buffer' });
  return stdout.toString('base64');
}

async function downloadWorkspace(controlRepository: string, controlToken: string, run: string, name: string, directory: string) {
  // The GitHub CLI downloads and safely extracts artifacts; central artifact reads use the workflow token, and the target read token keeps its scope.
  await exec('gh', ['run', 'download', run, '--repo', controlRepository, '--name', name, '--dir', directory], {
    env: { ...process.env, GH_TOKEN: controlToken },
  });
}

async function restoreRequestedWorkspace(options: {
  source: string;
  repositoryId: string;
  pullNumber: string;
  directory: string;
  snapshot: ReviewSnapshot;
  appSlug: string;
  token: string;
  controlRepository: string;
  controlToken: string;
  currentRun: string;
  api?: string;
}) {
  const automatic = options.source === 'automatic';
  if (options.source !== 'pr_comment' && !automatic) return null;
  const attempts = automatic ? await findAutomaticReviewAttempts({
    repository: options.snapshot.repository,
    repositoryId: options.repositoryId,
    pullNumber: options.pullNumber,
    baseSha: options.snapshot.baseSha,
    headSha: options.snapshot.headSha,
    appSlug: options.appSlug,
    token: options.token,
    api: options.api,
  }) : [];
  const matching = new Set(attempts.map(({ run }) => `${run.id}:${run.attempt}`).filter(run => run !== options.currentRun));
  if (automatic && matching.size === 0) return null;
  let partial = false;
  const previous = await findLatestReviewWorkspace({
    repositoryId: options.repositoryId,
    pullNumber: options.pullNumber,
    controlRepository: options.controlRepository,
    token: options.controlToken,
    currentRun: options.currentRun,
    api: options.api,
    accept: async workspace => {
      if (automatic && (!workspace.published || workspace.source !== 'automatic'
        || !matching.has(`${workspace.runId}:${workspace.runAttempt}`))) return false;
      const artifact = workspaceArtifactName({
        published: workspace.published,
        repositoryId: options.repositoryId,
        pullNumber: options.pullNumber,
        source: workspace.source,
        runId: workspace.runId,
        runAttempt: workspace.runAttempt,
      });
      await downloadWorkspace(options.controlRepository, options.controlToken, workspace.runId, artifact, options.directory);
      if (!automatic) return true;
      const coverage = parseReviewCoverage(JSON.parse(await readFile(path.join(options.directory, 'review-coverage.json'), 'utf8')));
      if (coverage.request.base_sha === options.snapshot.baseSha && coverage.request.head_sha === options.snapshot.headSha) {
        partial = pendingCoverage(coverage, inventoryDigest(coverage.ledger.map(entry => entry.path))).length > 0;
        return true;
      }
      await rm(options.directory, { recursive: true });
      return false;
    },
  });
  // A newer complete publication stops older partial recovery; only a successful Check can restore it as a checkpoint.
  if (!previous || (automatic && !partial)) return null;
  await exec('chmod', ['-R', 'a-w', options.directory]);
  return previous;
}

async function restoreCheckpoint(options: {
  targetPath: string;
  commits: string[];
  repositoryId: string;
  pullNumber: string;
  snapshot: ReviewSnapshot;
  appSlug: string;
  token: string;
  controlRepository: string;
  controlToken: string;
  graphql?: string;
  api?: string;
  directory: string;
}) {
  const checkpoint = await resolveReviewCheckpoint({
    targetPath: options.targetPath,
    commits: options.commits,
    repository: options.snapshot.repository,
    repositoryId: options.repositoryId,
    pullNumber: options.pullNumber,
    baseSha: options.snapshot.baseSha,
    headSha: options.snapshot.headSha,
    appSlug: options.appSlug,
    token: options.token,
    controlRepository: options.controlRepository,
    controlToken: options.controlToken,
    graphql: options.graphql,
    api: options.api,
  });
  if (!checkpoint) return null;
  const artifact = workspaceArtifactName({
    published: true,
    repositoryId: options.repositoryId,
    pullNumber: options.pullNumber,
    source: 'automatic',
    runId: checkpoint.runId,
    runAttempt: checkpoint.runAttempt,
  });
  await downloadWorkspace(options.controlRepository, options.controlToken, checkpoint.runId, artifact, options.directory);
  const coverage = parseReviewCoverage(JSON.parse(await readFile(path.join(options.directory, 'review-coverage.json'), 'utf8')));
  validateAuditCheckpoint(coverage, {
    repository: options.snapshot.repository,
    pullNumber: Number(options.pullNumber),
    base: options.snapshot.baseSha,
    head: checkpoint.headSha,
    run: checkpoint.runId,
    attempt: checkpoint.runAttempt,
  });
  await validateCoverageCompletion(coverage, inventoryDigest(coverage.ledger.map(entry => entry.path)));
  await exec('chmod', ['-R', 'a-w', options.directory]);
  return checkpoint;
}

export async function main() {
  const repository = requiredEnv('REVIEW_REPOSITORY');
  const repositoryId = requiredEnv('REVIEW_REPOSITORY_ID');
  const pullNumber = requiredEnv('REVIEW_PULL_NUMBER');
  const triggerSource = requiredEnv('REVIEW_TRIGGER_SOURCE');
  const commentId = process.env.REVIEW_COMMENT_ID ?? '';
  const commentRootId = process.env.REVIEW_COMMENT_ROOT_ID ?? '';
  const commentBody = process.env.REVIEW_COMMENT_BODY ?? '';
  const appSlug = requiredEnv('REVIEW_APP_SLUG');
  const token = requiredEnv('GH_TOKEN');
  const controlRepository = requiredEnv('GITHUB_REPOSITORY');
  const controlToken = requiredEnv('CONTROL_TOKEN');
  const runId = requiredEnv('GITHUB_RUN_ID');
  const runAttempt = requiredEnv('GITHUB_RUN_ATTEMPT');
  const outputPath = requiredEnv('GITHUB_OUTPUT');
  const api = process.env.GITHUB_API_URL;
  const graphql = process.env.GITHUB_GRAPHQL_URL;

  const snapshot: ReviewSnapshot = JSON.parse(await readFile(requiredEnv('REVIEW_SNAPSHOT_PATH'), 'utf8'));
  if (snapshot.repository !== repository || snapshot.pullNumber !== pullNumber) {
    throw new Error('PR snapshot does not match dispatch inputs');
  }
  const workspace = requiredEnv('GITHUB_WORKSPACE');
  const temporary = requiredEnv('RUNNER_TEMP');
  const control = fileURLToPath(new URL('../', import.meta.url));
  // The control plane is checked out at the pinned ref and the agent has not started; the Runner saves the publisher as a step output.
  // It is delivered before the request is persisted so the publisher can still save a recoverable scope if later input preparation fails.
  await appendFile(outputPath, `publisher_archive=${await archiveReviewPublisher(control)}\n`);

  const target = path.join(workspace, 'review-target');
  const base = path.join(workspace, 'review-base');
  const draft = path.join(workspace, 'review-workspace');
  const previousRequestDir = path.join(temporary, 'previous-request-workspace');
  const previousAuditDir = path.join(temporary, 'previous-review-workspace');
  const associationsPath = path.join(temporary, 'review-associations.json');
  const attributionPath = path.join(temporary, 'review-attribution.json');
  const contextPath = path.join(temporary, 'review-context/review-context.json');
  const progressPath = path.join(draft, 'review-progress.json');
  const inputPath = path.join(temporary, 'review-input.json');

  // Discussion reads run alongside the Git download; a read failure is thrown after this request is persisted so the scope stays recoverable.
  const discussion = readDiscussion(repository, pullNumber, undefined, undefined, appSlug).then(
    value => ({ status: 'fulfilled' as const, value }), reason => ({ status: 'rejected' as const, reason }),
  );
  const [, previous] = await Promise.all([
    checkoutReviewTarget(target, `${requiredEnv('GITHUB_SERVER_URL')}/${repository}.git`, snapshot.baseSha, snapshot.headSha),
    restoreRequestedWorkspace({
      source: triggerSource, repositoryId, pullNumber, directory: previousRequestDir, snapshot,
      appSlug, token, controlRepository, controlToken, currentRun: `${runId}:${runAttempt}`, api,
    }),
    triggerSource === 'automatic' ? undefined : validateReviewTrigger({
      repository, pullNumber, source: triggerSource, commentId, commentRootId, body: commentBody, token, api,
    }),
  ]);

  let previousCoverage = null;
  if (previous) {
    previousCoverage = await loadPreviousRequestCoverage({
      previousPath: previousRequestDir,
      repository,
      pullNumber: Number(pullNumber),
      runId: previous.runId,
      runAttempt: previous.runAttempt,
      source: previous.source,
      published: previous.published,
    });
    // An explicit request's old range may belong to another history; fetch versions per records, keeping failed scope and reverted changes.
    const ranges = previousCoverage.scope?.ranges ?? previousCoverage.default_plan?.ranges ?? [];
    await fetchReviewCommits(target, ranges.flatMap(range => [range.comparison_start, range.comparison_end]));
  }

  const mergeBase = await gitMergeBase(target, snapshot.baseSha, snapshot.headSha);
  const commits = await gitHeadCommits(target, mergeBase, snapshot.headSha);

  // Source attribution finishes before the request is persisted: it is written into trusted context, so the agent cannot rewrite source-reviewed files.
  // Thread requests review only the discussed file and skip source attribution.
  const attribution = triggerSource === 'thread'
    ? emptyAttribution
    : await attributeReviewSources({
      targetPath: target, repository, repositoryId, mergeBase, headSha: snapshot.headSha, appSlug, token, graphql,
    });
  await writeFile(attributionPath, `${JSON.stringify(attribution)}\n`, { encoding: 'utf8', mode: 0o600 });

  const request = buildReviewRequest({
    source: triggerSource,
    commentId,
    rootCommentId: commentRootId,
    text: commentBody,
    repository,
    pullNumber: Number(pullNumber),
    baseSha: snapshot.baseSha,
    headSha: snapshot.headSha,
    comparisonStart: mergeBase,
    runId,
    runAttempt,
  });
  const { context } = await sealReviewContext({
    request,
    targetPath: target,
    contextPath,
    progressPath,
    sourceReviewed: attribution.reviewed,
    previous: previousCoverage,
    outputPath,
  });

  const [checkpoint, associations] = await Promise.all([
    restoreCheckpoint({
      targetPath: target, commits, repositoryId, pullNumber, snapshot,
      appSlug, token, controlRepository, controlToken, graphql, api, directory: previousAuditDir,
    }),
    listReviewAssociations({ commits, repository, pullNumber: Number(pullNumber), token, graphql }),
    prepareReviewBase(target, base, snapshot.baseSha),
  ]);
  await writeFile(associationsPath, `${JSON.stringify(associations, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });

  const currentDiscussion = await discussion;
  if (currentDiscussion.status === 'rejected') throw currentDiscussion.reason;

  const previousRequestPath = previous ? previousRequestDir : '';
  const previousAuditPath = checkpoint ? previousAuditDir : '';
  await prepareReviewInput({
    snapshot,
    discussionSnapshot: currentDiscussion.value,
    context,
    associations,
    attribution,
    targetPath: target,
    basePath: base,
    workspacePath: draft,
    inputPath,
    previousPath: previousRequestPath || previousAuditPath || undefined,
    checkpointHead: checkpoint?.headSha,
  });

  const prompt = await loadReviewPrompt(control, parseReviewLanguage(process.env.REVIEW_LANGUAGE));
  const promptPath = path.join(temporary, 'review-prompt.md');
  await writeFile(promptPath, prompt, { mode: 0o600 });
  await appendFile(outputPath, [
    `previous_workspace=${previousAuditPath}`,
    `previous_request_workspace=${previousRequestPath}`,
    `checkpoint_head=${checkpoint?.headSha ?? ''}`,
    `prompt_path=${promptPath}`,
    '',
  ].join('\n'));
}

if (isMainModule(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
