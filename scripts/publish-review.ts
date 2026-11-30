import { createHash, randomUUID } from 'node:crypto';
import { access, appendFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defaultGithubApi, githubPaginate, githubRequest } from './github-api.ts';
import { createPublication, finishPublication, publicationSummary } from './publication.ts';
import {
  assertRequestReplyMatchesSource,
  parseReviewCoverage,
  pendingCoverage,
  persistReviewCoverage,
} from './review-coverage.ts';
import { parseReviewLanguage, reviewText, statusLabelText, type ReviewLanguage } from './review-language.ts';
import { isMainModule, matchAutomaticCheckRun, repositoryPattern, requiredEnv, shaPattern } from './review-protocol.ts';
import {
  automaticSummaryMarker,
  buildFooter,
  checkText,
  coverageNotice,
  isAutomaticSummary,
  isSuperseded,
  latestAutomaticSummary,
  metadataBlock,
  placeIndex,
  publicationTagPrefix,
  renderCollapsedSummary,
  renderFinding,
  renderIncompletePublicationNotice,
  renderSummaryHeading,
  renderSummaryScope,
  runLinkText,
  shortSha,
  statusMarker,
  summaryIndex,
  type CoverageCounts,
  type Footer,
  type RenderedComment,
  type RenderedThread,
} from './review-render.ts';
import { parseReviewResult, type ReviewResult } from './review-result.ts';
import { parseReviewUsage } from './review-usage.ts';

type PublishOptions = {
  language?: ReviewLanguage;
  result: ReviewResult;
  repository: string;
  pullNumber: number;
  botLogin: string;
  token: string;
  expectedHeadSha: string;
  previousHeadSha?: string;
  footer: Footer;
  runUrl: string;
  runId: number;
  // Returns the run number of this app's automatic review on the same head that started latest; comment requests never supersede a complete review.
  latestAutomaticRun: () => Promise<number>;
  publicationId: string;
  api: string;
  requestSource?: string;
  requestCommentId?: string;
  requestRootCommentId?: string;
  threadReplyOnly?: boolean;
  coverage?: CoverageCounts;
  coverageNotice?: string;
  fetchImpl?: typeof fetch;
  publication?: ReturnType<typeof createPublication>;
};

type PublishedReviewRecord = {
  id: number;
  body: string;
  html_url: string;
  user?: { login?: string };
};

type Publication = ReturnType<typeof createPublication>;
type OperationResult<T> = Awaited<ReturnType<Publication['run']>> & { value?: T };
type RequestFn = <T>(endpoint: string, init?: RequestInit) => Promise<T>;

const compose = (...parts: string[]) => parts.filter(Boolean).join('\n\n');
const firstLine = (body: string) => body.split('\n', 1)[0];

function github<T>(fetchImpl: typeof fetch, api: string, token: string, route: string, init: RequestInit = {}) {
  return githubRequest<T>({ url: `${api}${route}`, token, init, fetchImpl });
}

function listPullRecords<T>(fetchImpl: typeof fetch, api: string, token: string, route: string) {
  return githubPaginate<T>(async (page) => {
    const batch = await github<T[]>(fetchImpl, api, token, `${route}?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error(`Invalid GitHub list: ${route}`);
    return batch;
  });
}

async function reviewThreads(
  fetchImpl: typeof fetch,
  api: string,
  token: string,
  repository: string,
  pullNumber: number,
) {
  const [owner, repo] = repository.split('/');
  const threads: RenderedThread[] = [];
  let cursor: string | null = null;
  do {
    const result: any = await github(fetchImpl, api, token, '/graphql', {
      method: 'POST',
      body: JSON.stringify({
        query: 'query($owner:String!,$repo:String!,$pull:Int!,$cursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$pull){reviewThreads(first:100,after:$cursor){nodes{id isResolved comments(first:1){nodes{databaseId}}}pageInfo{hasNextPage endCursor}}}}}',
        variables: { owner, repo, pull: pullNumber, cursor },
      }),
    });
    if (result.errors?.length) throw new Error(`GitHub GraphQL: ${JSON.stringify(result.errors)}`);
    const page = result.data?.repository?.pullRequest?.reviewThreads;
    if (!Array.isArray(page?.nodes) || page.nodes.some((thread: RenderedThread) => typeof thread?.isResolved !== 'boolean')
      || typeof page.pageInfo?.hasNextPage !== 'boolean'
      || (page.pageInfo.hasNextPage && (typeof page.pageInfo.endCursor !== 'string' || !page.pageInfo.endCursor))) {
      throw new Error('Incomplete review thread page');
    }
    threads.push(...page.nodes);
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return threads;
}

async function applyThreadUpdates(ctx: {
  updates: ReviewResult['thread_updates'];
  language: ReviewLanguage;
  repository: string;
  route: string;
  expectedHeadSha: string;
  runLink: string;
  publication: Publication;
  comments: OperationResult<RenderedComment[]>;
  threads: OperationResult<RenderedThread[]>;
  fresh: Array<OperationResult<unknown>>;
  request: RequestFn;
  isBot: (item: { user?: { login?: string } }) => boolean;
  marker: (id: string, content: unknown) => string;
}) {
  const { language, repository, route, expectedHeadSha, runLink, publication, comments, threads, fresh, request, isBot, marker } = ctx;
  const statusUpdatePrefix = reviewText(language, '**状态更新：', '**Status update: ');
  for (const update of ctx.updates) {
    const id = `thread ${update.root_comment_id}`;
    const root = await publication.run(reviewText(language, `${id} 归属校验`, `${id} ownership validation`), [comments], async () => {
      const found = comments.value!.find(item => item.id === update.root_comment_id && item.in_reply_to_id == null);
      if (!found) throw new Error(`${update.root_comment_id} is not a root comment in this PR`);
      return found;
    });
    const label = statusLabelText(update.status, language);
    // Status marks carry this run's publication marker so a rerun recognizes marks it wrote.
    const statusTag = marker(`${id} status`, update);
    const statusLine = reviewText(language, `**${label}**（${shortSha(expectedHeadSha)}）：${update.evidence}`, `**${label}** (${shortSha(expectedHeadSha)}): ${update.evidence}`) + ` ${statusTag}${statusMarker}`;
    // Status sync, status marks, and replies are independent; failures are collected and the summary published after all three finish.
    await Promise.all([
      publication.run(reviewText(language, `${id} 状态同步`, `${id} status synchronization`), [root, threads, ...fresh], async () => {
        const thread = threads.value!.find(item => item.comments.nodes[0]?.databaseId === update.root_comment_id);
        if (!thread) throw new Error(`${update.root_comment_id} has no review thread in this PR`);
        const shouldResolve = update.status === 'resolved';
        if (thread.isResolved === shouldResolve) return;
        const mutation = shouldResolve
          ? 'mutation($thread:ID!){resolveReviewThread(input:{threadId:$thread}){thread{id}}}'
          : 'mutation($thread:ID!){unresolveReviewThread(input:{threadId:$thread}){thread{id}}}';
        const response: any = await request('/graphql', {
          method: 'POST', body: JSON.stringify({ query: mutation, variables: { thread: thread.id } }),
        });
        if (response.errors?.length) throw new Error(`GitHub GraphQL: ${JSON.stringify(response.errors)}`);
        const payload = shouldResolve ? response.data?.resolveReviewThread : response.data?.unresolveReviewThread;
        if (payload?.thread?.id !== thread.id) throw new Error('Missing thread mutation result');
      }),
      // Findings from this bot get the latest status marked on their first line; edits send no notification, and the reason is visible in the discussion.
      publication.run(reviewText(language, `${id} 状态标注`, `${id} status annotation`), [root, ...fresh], async () => {
        if (!isBot(root.value!)) return;
        const body = root.value!.body;
        const [first, ...others] = body.split('\n\n');
        const next = `${statusLine}\n\n${first.endsWith(statusMarker) ? others.join('\n\n') : body}`;
        if (next !== body) {
          await request(`/repos/${repository}/pulls/comments/${root.value!.id}`, {
            method: 'PATCH', body: JSON.stringify({ body: next }),
          });
        }
      }),
      // Closing only needs a mark; reintroduction and severity increases must notify people, and discussions opened by others cannot be edited, so both get replies.
      publication.run(reviewText(language, `${id} 状态回复`, `${id} status reply`), [root, ...fresh], async () => {
        if (update.status === 'resolved' && isBot(root.value!)) return;
        const tag = marker(`${id} evidence`, update);
        const replies = comments.value!.filter(item => item.in_reply_to_id === update.root_comment_id && isBot(item));
        if (replies.some(item => item.body.includes(tag))) return;
        const status = `${statusUpdatePrefix}${label}**`;
        // Skip when the latest status is unchanged. Closing this bot's findings only edits the mark without replying, so the mark is the latest status;
        // a mark written by this run means a rerun, and the reply still needs sending.
        const annotation = root.value!.body.split('\n\n', 1)[0];
        const unchanged = isBot(root.value!)
          ? annotation.endsWith(statusMarker) && annotation.startsWith(`**${label}**`) && !annotation.includes(statusTag)
          : replies.filter(item => item.body.startsWith(statusUpdatePrefix)).at(-1)?.body.startsWith(status);
        if (unchanged) return;
        await request(`${route}/comments/${update.root_comment_id}/replies`, {
          method: 'POST', body: JSON.stringify({ body: `${compose(status, update.evidence, runLink)}\n${tag}` }),
        });
      }),
    ]);
  }
}

export async function publishReview({
  language = 'zh-CN',
  result,
  repository,
  pullNumber,
  botLogin,
  token,
  expectedHeadSha,
  previousHeadSha = '',
  footer,
  runUrl,
  runId,
  latestAutomaticRun,
  publicationId,
  api,
  requestSource = 'automatic',
  requestCommentId = '',
  requestRootCommentId = '',
  threadReplyOnly = false,
  coverage,
  coverageNotice: partialNotice = '',
  fetchImpl = fetch,
  publication = createPublication(language),
}: PublishOptions) {
  if (!repositoryPattern.test(repository)) throw new Error('Invalid repository');
  if (!Number.isInteger(pullNumber) || pullNumber < 1) throw new Error('Invalid pull number');
  if (!/^[A-Za-z0-9-]+\[bot\]$/.test(botLogin)) throw new Error('Invalid review bot login');
  if (!shaPattern.test(expectedHeadSha)) throw new Error('Invalid review head');
  if (previousHeadSha && !shaPattern.test(previousHeadSha)) throw new Error('Invalid previous review head');
  if (!publicationId) throw new Error('Missing publication identity');
  if (!Number.isSafeInteger(runId) || runId < 1) throw new Error('Invalid review run id');

  // The overall schema is the shared prerequisite; an operation error does not affect other independent writes.
  parseReviewResult(JSON.stringify(result));
  const { run } = publication;
  const route = `/repos/${repository}/pulls/${pullNumber}`;
  const request: RequestFn = <T>(endpoint: string, init?: RequestInit) => github<T>(fetchImpl, api, token, endpoint, init);
  const isBot = (item: { user?: { login?: string } }) => item.user?.login?.toLowerCase() === botLogin.toLowerCase();
  const marker = (id: string, content: unknown) => `${publicationTagPrefix}${createHash('sha256')
    .update(JSON.stringify([publicationId, repository, pullNumber, expectedHeadSha, id, content])).digest('hex')} -->`;
  const needsReview = !threadReplyOnly || result.comments.length > 0;
  // The summary's finding index comes from current discussion state, so publishing the summary also needs the comment and thread lists.
  const needsComments = needsReview || result.thread_updates.length > 0 || requestSource === 'thread';
  const [comments, threads, reviews] = await Promise.all([
    needsComments ? run(reviewText(language, '读取 PR 评论', 'Read PR comments'), [], () =>
      listPullRecords<RenderedComment>(fetchImpl, api, token, `${route}/comments`)) : undefined,
    needsReview || result.thread_updates.length ? run(reviewText(language, '读取 PR thread', 'Read PR threads'), [], () =>
      reviewThreads(fetchImpl, api, token, repository, pullNumber)) : undefined,
    needsReview ? run(reviewText(language, '读取已发布 Review', 'Read published reviews'), [], () =>
      listPullRecords<PublishedReviewRecord>(fetchImpl, api, token, `${route}/reviews`)) : undefined,
  ]);

  // Only failures need a notice to readers; when everything succeeds, the state on GitHub is the execution result.
  const incompleteNotice = () =>
    renderIncompletePublicationNotice(publication.operations.filter(item => item.status !== 'succeeded').length, language);
  const runLink = metadataBlock(runLinkText(runUrl, language));
  const summaryTag = marker('summary', result);
  // The automatic summary marker shares the first line with the publication marker; model text starts after the title and cannot forge it.
  const summaryHead = requestSource === 'automatic' ? `${summaryTag}${automaticSummaryMarker}` : summaryTag;
  const ownSummary = () => reviews!.value!.find(item => isBot(item) && firstLine(item.body).includes(summaryTag));

  // Reviews of one PR run serially in the execution layer; the order of first Check creation is the execution order, and run numbers only identify runs.
  // A later complete automatic review supersedes older ones, and a rerun of an older run fails as a whole; partial comment requests never supersede a complete review.
  // A rerun prepares current discussion and runs the agent again, so a complete re-review after a comment request still judges status from the latest discussion.
  const fresh = requestSource === 'automatic' ? [await run(reviewText(language, '确认没有更新的审查', 'Check for newer reviews'), [], async () => {
    const latest = await latestAutomaticRun();
    if (latest !== runId) throw new Error(`Run ${latest} has already started reviewing this head; rerun of run ${runId} must not overwrite it`);
  })] : [];

  if (result.thread_updates.length) {
    await applyThreadUpdates({
      updates: result.thread_updates, language, repository, route, expectedHeadSha, runLink,
      publication, comments: comments!, threads: threads!, fresh, request, isBot, marker,
    });
  }

  if (requestSource === 'thread') {
    await run(reviewText(language, '请求回复', 'Reply to request'), [comments!], async () => {
      if (!/^[0-9]+$/.test(requestRootCommentId)) throw new Error('Thread request is missing its root comment');
      const root = comments!.value!.find(item => item.id === Number(requestRootCommentId) && item.in_reply_to_id == null);
      if (!root) throw new Error(`${requestRootCommentId} is not a root comment in this PR`);
      const tag = marker(`request ${requestCommentId}`, result.request_reply);
      const existing = comments!.value!.find(item => item.in_reply_to_id === root.id && isBot(item) && item.body.includes(tag));
      // Thread-only replies have no review body, so coverage gaps are disclosed in the reply.
      const coverageGap = !needsReview ? partialNotice : '';
      const body = `${compose(incompleteNotice(), coverageGap, result.request_reply!.body, runLink)}\n${tag}`;
      if (existing) {
        if (existing.body !== body) {
          await request(`/repos/${repository}/pulls/comments/${existing.id}`, {
            method: 'PATCH', body: JSON.stringify({ body }),
          });
        }
        return;
      }
      await request(`${route}/comments/${root.id}/replies`, {
        method: 'POST', body: JSON.stringify({ body }),
      });
    });
  }

  let reviewUrl = '';
  if (needsReview) {
    const findings = result.comments.map((comment, index) => ({
      comment,
      id: `finding ${index + 1} (${comment.path}:${comment.line ?? 'file'})`,
      tag: marker(`finding ${index + 1} (${comment.path}:${comment.line ?? 'file'})`, comment),
    }));
    const inline = findings.filter(({ comment }) => comment.line !== null);
    const fileLevel = findings.filter(({ comment }) => comment.line === null);
    // Review creation comments do not support file-level discussions, so they are posted separately; like inline findings they have thread state and can be indexed and closed next round.
    // They are posted before the summary, which depends on them: once the summary exists, every listed discussion exists, so later reviews never miss them. Reruns deduplicate by marker.
    const posted = [];
    for (const { comment, id, tag: findingTag } of fileLevel) {
      posted.push(await run(id, [comments!, ...fresh], async () => {
        if (comments!.value!.some(item => isBot(item) && item.body.includes(findingTag))) return;
        await request(`${route}/comments`, {
          method: 'POST',
          body: JSON.stringify({
            body: `${renderFinding(comment, language)}\n\n${findingTag}`,
            commit_id: expectedHeadSha,
            path: comment.path,
            subject_type: 'file',
          }),
        });
      }));
    }
    const review = await run(reviewText(language, 'Review 正文', 'Review body'), [reviews!, comments!, threads!, ...fresh, ...posted], async () => {
      const automatic = requestSource === 'automatic';
      const index = summaryIndex({
        result, findings: findings.map(item => item.tag), comments: comments!.value!.filter(isBot),
        allComments: comments!.value!, threads: threads!.value!, language,
      });
      const heading = renderSummaryHeading({ fix: index.fix, confirm: index.confirm, coverage, language });
      const scope = renderSummaryScope({ expectedHeadSha, previousHeadSha, coverage, language });
      // GitHub comments render single newlines as line breaks, so the two run-information lines need no blank line.
      const render = (first: string) => `${first}\n${compose(heading, incompleteNotice(), partialNotice,
        placeIndex(result.body, index.markdown, language))}\n\n---\n\n${metadataBlock(`${footer.links} · ${scope}\n${footer.details}`)}`;
      // When a rerun finds its own summary it only updates publication results; collapse or in-place update by a newer run is stopped by the prerequisite check.
      const existing = ownSummary();
      if (existing) {
        const body = render(firstLine(existing.body));
        if (existing.body !== body) {
          await request(`${route}/reviews/${existing.id}`, { method: 'PUT', body: JSON.stringify({ body }) });
        }
        return { id: existing.id, url: existing.html_url };
      }
      const latest = automatic ? latestAutomaticSummary(reviews!.value!.filter(isBot)) : undefined;
      // With no new findings, no status changes, and an unchanged title, update the latest summary in place without a new timeline entry or notification.
      if (latest && !result.comments.length && !result.thread_updates.length && latest.body.split('\n')[1] === heading) {
        // Keep earlier rounds' publication markers so reruns of older runs can still find this summary.
        const body = render(`${firstLine(latest.body).slice(0, -automaticSummaryMarker.length)}${summaryHead}`);
        await request(`${route}/reviews/${latest.id}`, { method: 'PUT', body: JSON.stringify({ body }) });
        return { id: latest.id, url: latest.html_url };
      }
      // New findings sit under the same review, one timeline entry per round; lines were checked against the PR diff at submission.
      const response = await request<{ id: number; html_url: string }>(`${route}/reviews`, {
        method: 'POST',
        body: JSON.stringify({
          body: render(summaryHead),
          commit_id: expectedHeadSha,
          event: 'COMMENT',
          ...(inline.length ? {
            comments: inline.map(({ comment, tag: findingTag }) => ({
              path: comment.path,
              line: comment.line,
              side: 'RIGHT',
              body: `${renderFinding(comment, language)}\n\n${findingTag}`,
              ...(comment.start_line === null ? {} : { start_line: comment.start_line, start_side: 'RIGHT' }),
            })),
          } : {}),
        }),
      });
      return { id: response.id, url: response.html_url };
    });
    reviewUrl = review.value?.url ?? '';
    // The latest automatic summary is the current conclusion; older automatic summaries collapse to a one-line pointer with the original in a collapsed block for expanding and next-round reading.
    // A rerun reusing the current summary checks the same way and completes collapses that failed last time.
    // Discussions below are unaffected and open findings still show. Comment request replies cover only the requested scope, so they neither collapse other summaries nor get collapsed.
    if (requestSource === 'automatic' && review.value) {
      const older = reviews!.value!.filter(item => isBot(item) && item.id < review.value!.id
        && isAutomaticSummary(item.body) && !isSuperseded(item.body));
      for (const item of older) {
        await run(reviewText(language, `收起旧 Review ${item.id}`, `Collapse previous Review ${item.id}`), [review], async () => {
          const body = renderCollapsedSummary(item.body, expectedHeadSha, review.value!.url, language);
          await request(`${route}/reviews/${item.id}`, { method: 'PUT', body: JSON.stringify({ body }) });
        });
      }
    }
  }
  return { reviewUrl, operations: publication.operations };
}

// The review job creates the Check when it starts in the serial execution queue; external_id is repositoryId:PR:base:head:source:run:attempt, written only by the trusted workflow.
export async function latestAutomaticRun({ api, token, repository, repositoryId, pullNumber, headSha, appSlug, fetchImpl }: {
  api: string; token: string; repository: string; repositoryId: string; pullNumber: number; headSha: string; appSlug: string;
  fetchImpl: typeof fetch;
}) {
  const firstChecks = new Map<number, number>();
  // The default latest filter keeps only the newest Check of a name; a rerun of an older run would hide newer runs, so read the full history.
  const checks = await githubPaginate(async (page) => {
    const body = await github<{ check_runs?: Array<{ id: number; external_id?: string | null; app?: { slug?: string } | null }> }>(fetchImpl, api, token,
      `/repos/${repository}/commits/${headSha}/check-runs?filter=all&per_page=100&page=${page}`);
    if (!Array.isArray(body.check_runs)) throw new Error('Invalid check run page');
    return body.check_runs;
  });
  for (const check of checks) {
    if (check.app?.slug !== appSlug) continue;
    const run = matchAutomaticCheckRun(check.external_id, { repositoryId, pullNumber: String(pullNumber), headSha });
    if (run) {
      const runId = Number(run.id);
      firstChecks.set(runId, Math.min(firstChecks.get(runId) ?? Infinity, check.id));
    }
  }
  let latest = 0;
  let lastCheck = 0;
  for (const [runId, checkId] of firstChecks) {
    if (checkId > lastCheck) { latest = runId; lastCheck = checkId; }
  }
  if (!latest) throw new Error('No automatic review Check found for this head');
  return latest;
}

function optionalNumber(value: string | undefined) {
  return value === undefined || value === '' ? undefined : Number(value);
}

export async function main() {
  const language = parseReviewLanguage(process.env.REVIEW_LANGUAGE);
  const publication = createPublication(language);
  const input = await publication.run(reviewText(language, '发布前校验', 'Pre-publication validation'), [], async () => {
    const resultPath = requiredEnv('REVIEW_RESULT_PATH');
    await access(resultPath).catch(() => {
      throw new Error('The agent ended without calling submit_review; there is no review result to publish');
    });
    const result = parseReviewResult(await readFile(resultPath, 'utf8'));
    const coveragePath = requiredEnv('REVIEW_COVERAGE_PATH');
    const coverage = parseReviewCoverage(JSON.parse(await readFile(coveragePath, 'utf8')));
    // The request is bound by the preparation step of the same trusted job; the publication target never comes from the model result.
    const request = coverage.request;
    if (!coverage.scope) throw new Error('Missing published review scope');
    assertRequestReplyMatchesSource(request.source, result.request_reply);
    const pending = pendingCoverage(coverage, requiredEnv('REVIEW_INVENTORY_DIGEST'));
    const total = coverage.ledger.filter((entry) => entry.status !== 'out_of_scope' || coverage.scope!.mode === 'full').length;
    const sourceReviewed = coverage.ledger.filter((entry) => entry.status === 'source_reviewed').length;
    const usage = parseReviewUsage(JSON.parse(await readFile(path.join(path.dirname(coveragePath), 'review-usage.json'), 'utf8')));
    const footer = buildFooter({
      language,
      runUrl: requiredEnv('REVIEW_RUN_URL'),
      workspaceUrl: requiredEnv('REVIEW_WORKSPACE_URL'),
      model: requiredEnv('REVIEW_MODEL'),
      thinkingLevel: process.env.REVIEW_THINKING_LEVEL,
      durationSeconds: optionalNumber(process.env.REVIEW_DURATION_SECONDS),
      totalTokens: usage.total.totalTokens,
      cost: optionalNumber(process.env.REVIEW_COST),
      controlSha: process.env.GITHUB_SHA,
      priceKnown: usage.priceKnown,
    });
    const counts = { reviewed: total - pending.length, total, sourceReviewed };
    const record = { footer, usage, result, coverage: counts, language };
    const api = process.env.GITHUB_API_URL ?? defaultGithubApi;
    const token = requiredEnv('GH_TOKEN');
    const botLogin = requiredEnv('REVIEW_BOT_LOGIN');
    const options: PublishOptions = {
      language,
      publication,
      publicationId: requiredEnv('REVIEW_RUN_URL'),
      result,
      footer,
      runUrl: requiredEnv('REVIEW_RUN_URL'),
      runId: Number(requiredEnv('REVIEW_RUN_ID')),
      latestAutomaticRun: () => latestAutomaticRun({
        api,
        token,
        repository: request.repository,
        repositoryId: requiredEnv('REVIEW_REPOSITORY_ID'),
        pullNumber: request.pull_number,
        headSha: request.head_sha,
        appSlug: botLogin.replace(/\[bot\]$/, ''),
        fetchImpl: fetch,
      }),
      repository: request.repository,
      pullNumber: request.pull_number,
      expectedHeadSha: request.head_sha,
      previousHeadSha: process.env.REVIEW_CHECKPOINT_HEAD ?? '',
      botLogin,
      token,
      api,
      requestSource: request.source,
      requestCommentId: request.comment_id ?? '',
      requestRootCommentId: request.root_comment_id ?? '',
      threadReplyOnly: request.source === 'thread' && coverage.scope.mode === 'focused',
      coverage: counts,
      coverageNotice: coverageNotice(pending, total, language),
    };
    return { coverage, coveragePath, options, pending, total, record };
  });
  let reviewUrl = '';
  if (input.status === 'succeeded' && process.env.GITHUB_OUTPUT) {
    // The Check conclusion trusts only trusted coverage: with unreviewed files it can never be success.
    await appendFile(process.env.GITHUB_OUTPUT, `coverage_pending=${input.value!.pending.length}\ncoverage_total=${input.value!.total}\n`);
  }
  if (input.status === 'succeeded') {
    try {
      reviewUrl = (await publishReview(input.value!.options)).reviewUrl;
    } catch (error) {
      await publication.run(reviewText(language, '发布器初始化或调度', 'Publisher initialization or scheduling'), [], async () => { throw error; });
    }
  } else {
    await publication.run(reviewText(language, '发布写入', 'Publish writes'), [input], async () => {});
  }
  const report = { reviewUrl, operations: publication.operations };
  await finishPublication(publication, {
    saveReport: async () => {
      const reportPath = path.join(path.dirname(requiredEnv('REVIEW_COVERAGE_PATH')), 'publication-report.json');
      await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    },
    writeSummary: process.env.GITHUB_STEP_SUMMARY
      ? () => appendFile(process.env.GITHUB_STEP_SUMMARY!, publicationSummary(report.operations, reviewText(language, 'GitHub 发布操作', 'GitHub publication operations'), language))
      : undefined,
    // Handed to Check completion through a step output; the agent cannot write this step's outputs.
    writeCheckText: process.env.GITHUB_OUTPUT ? () => {
      const delimiter = `check_text_${randomUUID()}`;
      const text = checkText({ language, ...input.value?.record, operations: report.operations });
      return appendFile(process.env.GITHUB_OUTPUT!, `check_text<<${delimiter}\n${text}\n${delimiter}\n`);
    } : undefined,
    saveCoverage: input.status === 'succeeded' ? async (complete) => {
      const { coverage, coveragePath, pending } = input.value!;
      await persistReviewCoverage(coveragePath, {
        ...coverage,
        status: complete ? 'published' : 'draft',
        complete_audit: complete && !pending.length && coverage.request.source === 'automatic' && coverage.scope!.mode === 'full',
        updated_at: new Date().toISOString(),
      });
    } : undefined,
  });
  const summary = publicationSummary(report.operations, reviewText(language, '发布', 'Publication'), language);
  console.log(`Review URL: ${report.reviewUrl}`);
  if (report.operations.some(item => item.status !== 'succeeded')) {
    console.error(summary);
    process.exitCode = 1;
  } else {
    console.log(summary);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
