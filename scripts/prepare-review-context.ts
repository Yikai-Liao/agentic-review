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
  buildReviewRequest, inventoryDigest, loadPreviousRequestCoverage, parseReviewCoverage,
  pendingCoverage, sealReviewContext, validateAuditCheckpoint, validateCoverageCompletion,
} from './review-coverage.ts';
import { parseReviewLanguage } from './review-language.ts';
import { isMainModule, requiredEnv } from './cli.ts';
import { workspaceArtifactName } from './review-protocol.ts';
import { validateReviewTrigger } from './validate-review-trigger.ts';
import { downloadAttachments, downloadVideos, extractImages, extractVideos, ffmpegOnPath, stageVideoAttachments, unavailableMetadata } from './pr-image-attachments.ts';

const exec = promisify(execFile);

export async function archiveReviewPublisher(control: string) {
  // Read the trusted preparation worktree directly so packing never triggers extra partial-clone downloads.
  const { stdout } = await exec('tar', ['-czf', '-', '-C', control, 'scripts', 'package.json'], { encoding: 'buffer' });
  return stdout.toString('base64');
}

type RunContext = {
  repository: string; repositoryId: string; pullNumber: string; source: string;
  appSlug: string; token: string; controlRepository: string; controlToken: string;
  runId: string; runAttempt: string; snapshot: ReviewSnapshot; api?: string; graphql?: string;
};

async function downloadWorkspace(ctx: RunContext, run: string, name: string, directory: string) {
  // The GitHub CLI downloads and safely extracts artifacts; central artifact reads use the workflow token, and the target read token keeps its scope.
  await exec('gh', ['run', 'download', run, '--repo', ctx.controlRepository, '--name', name, '--dir', directory], {
    env: { ...process.env, GH_TOKEN: ctx.controlToken },
  });
}

async function restoreRequestedWorkspace(ctx: RunContext, directory: string) {
  const automatic = ctx.source === 'automatic';
  if (ctx.source !== 'pr_comment' && !automatic) return null;
  const currentRun = `${ctx.runId}:${ctx.runAttempt}`;
  const attempts = automatic ? await findAutomaticReviewAttempts({
    repository: ctx.repository, repositoryId: ctx.repositoryId, pullNumber: ctx.pullNumber,
    baseSha: ctx.snapshot.baseSha, headSha: ctx.snapshot.headSha, appSlug: ctx.appSlug, token: ctx.token, api: ctx.api,
  }) : [];
  const matching = new Set(attempts.map(({ run }) => `${run.id}:${run.attempt}`).filter(run => run !== currentRun));
  if (automatic && matching.size === 0) return null;
  let partial = false;
  const previous = await findLatestReviewWorkspace({
    repositoryId: ctx.repositoryId, pullNumber: ctx.pullNumber, controlRepository: ctx.controlRepository,
    token: ctx.controlToken, currentRun, api: ctx.api,
    accept: async workspace => {
      if (automatic && (!workspace.published || workspace.source !== 'automatic' || !matching.has(`${workspace.runId}:${workspace.runAttempt}`))) return false;
      const artifact = workspaceArtifactName({ published: workspace.published, repositoryId: ctx.repositoryId, pullNumber: ctx.pullNumber, source: workspace.source, runId: workspace.runId, runAttempt: workspace.runAttempt });
      await downloadWorkspace(ctx, workspace.runId, artifact, directory);
      if (!automatic) return true;
      const coverage = parseReviewCoverage(JSON.parse(await readFile(path.join(directory, 'review-coverage.json'), 'utf8')));
      if (coverage.request.base_sha === ctx.snapshot.baseSha && coverage.request.head_sha === ctx.snapshot.headSha) {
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

async function restoreCheckpoint(ctx: RunContext, targetPath: string, commits: string[], directory: string) {
  const checkpoint = await resolveReviewCheckpoint({
    targetPath, commits, repository: ctx.repository, repositoryId: ctx.repositoryId, pullNumber: ctx.pullNumber,
    baseSha: ctx.snapshot.baseSha, headSha: ctx.snapshot.headSha, appSlug: ctx.appSlug, token: ctx.token,
    controlRepository: ctx.controlRepository, controlToken: ctx.controlToken, graphql: ctx.graphql, api: ctx.api,
  });
  if (!checkpoint) return null;
  const artifact = workspaceArtifactName({ published: true, repositoryId: ctx.repositoryId, pullNumber: ctx.pullNumber, source: 'automatic', runId: checkpoint.runId, runAttempt: checkpoint.runAttempt });
  await downloadWorkspace(ctx, checkpoint.runId, artifact, directory);
  const coverage = parseReviewCoverage(JSON.parse(await readFile(path.join(directory, 'review-coverage.json'), 'utf8')));
  validateAuditCheckpoint(coverage, { repository: ctx.repository, pullNumber: Number(ctx.pullNumber), base: ctx.snapshot.baseSha, head: checkpoint.headSha, run: checkpoint.runId, attempt: checkpoint.runAttempt });
  await validateCoverageCompletion(coverage, inventoryDigest(coverage.ledger.map(entry => entry.path)));
  await exec('chmod', ['-R', 'a-w', directory]);
  return checkpoint;
}

export async function main() {
  const snapshot: ReviewSnapshot = JSON.parse(await readFile(requiredEnv('REVIEW_SNAPSHOT_PATH'), 'utf8'));
  const ctx: RunContext = {
    repository: requiredEnv('REVIEW_REPOSITORY'), repositoryId: requiredEnv('REVIEW_REPOSITORY_ID'),
    pullNumber: requiredEnv('REVIEW_PULL_NUMBER'), source: requiredEnv('REVIEW_TRIGGER_SOURCE'),
    appSlug: requiredEnv('REVIEW_APP_SLUG'), token: requiredEnv('GH_TOKEN'),
    controlRepository: requiredEnv('GITHUB_REPOSITORY'), controlToken: requiredEnv('CONTROL_TOKEN'),
    runId: requiredEnv('GITHUB_RUN_ID'), runAttempt: requiredEnv('GITHUB_RUN_ATTEMPT'),
    snapshot, api: process.env.GITHUB_API_URL, graphql: process.env.GITHUB_GRAPHQL_URL,
  };
  if (snapshot.repository !== ctx.repository || snapshot.pullNumber !== ctx.pullNumber) throw new Error('PR snapshot does not match dispatch inputs');
  const commentId = process.env.REVIEW_COMMENT_ID ?? '', commentRootId = process.env.REVIEW_COMMENT_ROOT_ID ?? '', commentBody = process.env.REVIEW_COMMENT_BODY ?? '';
  const workspace = requiredEnv('GITHUB_WORKSPACE'), temporary = requiredEnv('RUNNER_TEMP'), outputPath = requiredEnv('GITHUB_OUTPUT');
  const control = fileURLToPath(new URL('../', import.meta.url));
  // The control plane is checked out at the pinned ref and the agent has not started; the Runner saves the publisher as a step output.
  // It is delivered before the request is persisted so the publisher can still save a recoverable scope if later input preparation fails.
  await appendFile(outputPath, `publisher_archive=${await archiveReviewPublisher(control)}\n`);

  const target = path.join(workspace, 'review-target'), base = path.join(workspace, 'review-base'), draft = path.join(workspace, 'review-workspace');
  const previousRequestDir = path.join(temporary, 'previous-request-workspace'), previousAuditDir = path.join(temporary, 'previous-review-workspace');
  const associationsPath = path.join(temporary, 'review-associations.json');
  const contextPath = path.join(temporary, 'review-context/review-context.json'), progressPath = path.join(draft, 'review-progress.json');
  const inputPath = path.join(temporary, 'review-input.json');

  // Discussion reads run alongside the Git download; a read failure is thrown after this request is persisted so the scope stays recoverable.
  const discussion = readDiscussion(ctx.repository, ctx.pullNumber, undefined, undefined, ctx.appSlug).then(
    value => ({ status: 'fulfilled' as const, value }), reason => ({ status: 'rejected' as const, reason }),
  );
  const [, previous] = await Promise.all([
    checkoutReviewTarget(target, `${requiredEnv('GITHUB_SERVER_URL')}/${ctx.repository}.git`, snapshot.baseSha, snapshot.headSha),
    restoreRequestedWorkspace(ctx, previousRequestDir),
    ctx.source === 'automatic' ? undefined : validateReviewTrigger({
      repository: ctx.repository, pullNumber: ctx.pullNumber, source: ctx.source,
      commentId, commentRootId, body: commentBody, token: ctx.token, api: ctx.api,
    }),
  ]);
  const previousCoverage = previous ? await loadPreviousRequestCoverage({
    previousPath: previousRequestDir, repository: ctx.repository, pullNumber: Number(ctx.pullNumber),
    runId: previous.runId, runAttempt: previous.runAttempt, source: previous.source, published: previous.published,
  }) : null;
  if (previousCoverage) {
    // An explicit request's old range may belong to another history; fetch versions per records, keeping failed scope and reverted changes.
    const ranges = previousCoverage.scope?.ranges ?? previousCoverage.default_plan?.ranges ?? [];
    await fetchReviewCommits(target, ranges.flatMap(range => [range.comparison_start, range.comparison_end]));
  }
  const mergeBase = await gitMergeBase(target, snapshot.baseSha, snapshot.headSha);
  const commits = await gitHeadCommits(target, mergeBase, snapshot.headSha);
  // Source attribution finishes before the request is persisted so the agent cannot rewrite source-reviewed files.
  const attribution = ctx.source === 'thread' ? emptyAttribution : await attributeReviewSources({
    targetPath: target, repository: ctx.repository, repositoryId: ctx.repositoryId, mergeBase,
    headSha: snapshot.headSha, appSlug: ctx.appSlug, token: ctx.token, graphql: ctx.graphql,
  });
  const request = buildReviewRequest({
    source: ctx.source, commentId, rootCommentId: commentRootId, text: commentBody, repository: ctx.repository,
    pullNumber: Number(ctx.pullNumber), baseSha: snapshot.baseSha, headSha: snapshot.headSha,
    comparisonStart: mergeBase, runId: ctx.runId, runAttempt: ctx.runAttempt,
  });
  const { context } = await sealReviewContext({
    request, targetPath: target, contextPath, progressPath, sourceReviewed: attribution.reviewed, previous: previousCoverage, outputPath,
  });
  const [checkpoint, associations] = await Promise.all([
    restoreCheckpoint(ctx, target, commits, previousAuditDir),
    listReviewAssociations({ commits, repository: ctx.repository, pullNumber: Number(ctx.pullNumber), token: ctx.token, graphql: ctx.graphql }),
    prepareReviewBase(target, base, snapshot.baseSha),
  ]);
  await writeFile(associationsPath, `${JSON.stringify(associations, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  const currentDiscussion = await discussion;
  if (currentDiscussion.status === 'rejected') throw currentDiscussion.reason;
  let metadataFailure: string | undefined;
  let attachmentHtml: { body_html?: string } = {};
  try {
    const response = await fetch(`${ctx.api ?? 'https://api.github.com'}/repos/${ctx.repository}/pulls/${ctx.pullNumber}`, {
      headers: { Accept: 'application/vnd.github.html+json', Authorization: `Bearer ${ctx.token}`, 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (!response.ok) metadataFailure = `GitHub metadata HTTP ${response.status}`;
    else attachmentHtml = await response.json() as { body_html?: string };
  } catch { metadataFailure = 'GitHub metadata request failed'; }
  const attachmentItems = extractImages(typeof attachmentHtml.body_html === 'string' ? attachmentHtml.body_html : '', 'pr_body');
  for (const comment of currentDiscussion.value.discussion.issue_comments) {
    if (typeof comment.body_html === 'string') attachmentItems.push(...extractImages(comment.body_html, `pr_comment:${comment.id}`));
  }
  const videoItems = extractVideos(typeof attachmentHtml.body_html === 'string' ? attachmentHtml.body_html : '', 'pr_body');
  for (const comment of currentDiscussion.value.discussion.issue_comments) if (typeof comment.body_html === 'string') videoItems.push(...extractVideos(comment.body_html, `pr_comment:${comment.id}`));
  const stagedVideoPath = path.join(temporary, 'review-context/video-attachments.json');
  const stagedVideos = await stageVideoAttachments(videoItems, stagedVideoPath);
  const hasFfmpeg = await ffmpegOnPath();
  const videoAttachments = hasFfmpeg ? await downloadVideos(stagedVideos, path.join(temporary, 'review-context/attachments')) : [];
  const attachments = [...await downloadAttachments(attachmentItems, path.join(temporary, 'review-context/attachments')), ...videoAttachments];
  if (metadataFailure) attachments.push(unavailableMetadata(metadataFailure));
  await writeFile(path.join(temporary, 'review-context/attachments.json'), `${JSON.stringify(attachments, null, 2)}\n`, { mode: 0o400 });
  const previousRequestPath = previous ? previousRequestDir : '', previousAuditPath = checkpoint ? previousAuditDir : '';
  await prepareReviewInput({
    snapshot, discussionSnapshot: currentDiscussion.value, context, associations, attribution,
    targetPath: target, basePath: base, workspacePath: draft, inputPath,
    attachments,
    previousPath: previousRequestPath || previousAuditPath || undefined, checkpointHead: checkpoint?.headSha,
  });
  const promptPath = path.join(temporary, 'review-prompt.md');
  await writeFile(promptPath, await loadReviewPrompt(control, parseReviewLanguage(process.env.REVIEW_LANGUAGE)), { mode: 0o600 });
  await appendFile(outputPath, [
    `has_video_attachments=${stagedVideos.length > 0 && !hasFfmpeg ? 'true' : 'false'}`,
    `previous_workspace=${previousAuditPath}`, `previous_request_workspace=${previousRequestPath}`,
    `checkpoint_head=${checkpoint?.headSha ?? ''}`, `prompt_path=${promptPath}`, '',
  ].join('\n'));
}

if (isMainModule(import.meta.url)) main().catch(error => { console.error(error); process.exitCode = 1; });
