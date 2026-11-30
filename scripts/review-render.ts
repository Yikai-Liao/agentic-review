import type { PublicationOperation } from './publication.ts';
import {
  findingLabelFromText,
  findingLabelText,
  reportHeading,
  reviewText,
  statusLabelText,
  type ReviewLanguage,
} from './review-language.ts';
import { findingLabels, threadStatuses, type FindingLabel, type ReviewResult } from './review-result.ts';
import { parseReviewUsage, reviewMetadataEnd, reviewMetadataStart, type ReviewUsage } from './review-usage.ts';

// Pure, side-effect-free rendering and marker parsing for GitHub review summaries,
// findings, status annotations, Check details, and coverage notices.

export type FooterMetadata = {
  language?: ReviewLanguage;
  runUrl: string;
  workspaceUrl: string;
  model: string;
  thinkingLevel?: string;
  durationSeconds?: number;
  totalTokens?: number;
  cost?: number;
  controlSha?: string;
  priceKnown?: boolean;
};

// The footer has two lines: clickable links and review position first, run information second.
export type Footer = { links: string; details: string };

export type CoverageCounts = { reviewed: number; total: number; sourceReviewed: number };

export type CheckRecord = {
  language?: ReviewLanguage;
  footer?: Footer;
  usage?: ReviewUsage;
  coverage?: CoverageCounts;
  result?: ReviewResult;
  operations: PublicationOperation[];
};

export type RenderedComment = {
  id: number;
  in_reply_to_id: number | null;
  body: string;
  html_url?: string;
  user?: { login?: string };
};

export type RenderedThread = {
  id: string;
  isResolved: boolean;
  comments: { nodes: Array<{ databaseId: number }> };
};

export const publicationTagPrefix = '<!-- agentic-review-publication:';
export const statusMarker = '<!-- agentic-review:status -->';
export const automaticSummaryMarker = '<!-- agentic-review:automatic-summary -->';
export const supersededMarker = '<!-- agentic-review:superseded -->';

export const shortSha = (sha: string) => `\`${sha.slice(0, 7)}\``;
export const runLinkText = (runUrl: string, language: ReviewLanguage) => `[${reviewText(language, '运行记录', 'Workflow run')}](${runUrl})`;
// Fixed markers let the next round's input strip run information; cost details go to the Check for retrospectives.
export const metadataBlock = (text: string) => `${reviewMetadataStart}\n${text}\n${reviewMetadataEnd}`;
export const isAutomaticSummary = (body: string) => body.split('\n', 1)[0].endsWith(automaticSummaryMarker);
export const isSuperseded = (body: string) => body.split('\n', 2)[1]?.endsWith(supersededMarker) ?? false;

export function latestAutomaticSummary<T extends { id: number; body: string }>(reviews: T[]): T | undefined {
  return reviews
    .filter(item => isAutomaticSummary(item.body) && !isSuperseded(item.body))
    .reduce<T | undefined>((latest, item) => (!latest || item.id > latest.id ? item : latest), undefined);
}

const dollars = (value: number) => (value > 0 && value < 0.0001 ? '<$0.0001' : `$${value.toFixed(4)}`);
const labelOrder = Object.keys(findingLabels);

function formatNumber(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

function formatDuration(value: number, language: ReviewLanguage) {
  let seconds = Math.round(value);
  const hours = Math.floor(seconds / 3600);
  seconds %= 3600;
  const minutes = Math.floor(seconds / 60);
  seconds %= 60;
  return language === 'en'
    ? [hours && `${hours}h`, minutes && `${minutes}m`, `${seconds}s`].filter(Boolean).join(' ')
    : [hours && `${hours} 小时`, minutes && `${minutes} 分`, `${seconds} 秒`].filter(Boolean).join(' ');
}

export function buildFooter({
  language = 'zh-CN',
  runUrl,
  workspaceUrl,
  model,
  thinkingLevel,
  durationSeconds,
  totalTokens,
  cost,
  controlSha,
  priceKnown,
}: FooterMetadata): Footer {
  const details = [
    thinkingLevel && thinkingLevel !== 'off'
      ? reviewText(language, `${model}（推理 ${thinkingLevel}）`, `${model} (reasoning ${thinkingLevel})`)
      : model,
  ];
  if (Number.isFinite(durationSeconds)) {
    details.push(reviewText(language, `用时 ${formatDuration(durationSeconds!, language)}`, `Duration ${formatDuration(durationSeconds!, language)}`));
  }
  if (Number.isFinite(totalTokens)) {
    details.push(`${formatNumber(totalTokens!)} token`);
  }
  if (cost === undefined || priceKnown === false) {
    details.push(reviewText(language, '费用未提供', 'Cost unavailable'));
  } else {
    if (!Number.isFinite(cost) || cost < 0) throw new Error('Invalid review cost');
    details.push(reviewText(language, `费用约 ${dollars(cost)}`, `Estimated cost ${dollars(cost)}`));
  }
  if (controlSha) details.push(reviewText(language, `规则 \`${controlSha.slice(0, 7)}\``, `Rules \`${controlSha.slice(0, 7)}\``));
  return {
    links: `${runLinkText(runUrl, language)} · [${reviewText(language, '审查工作稿', 'Review workspace')}](${workspaceUrl})`,
    details: details.join(' · '),
  };
}

export function usageDetails(usage: ReviewUsage, language: ReviewLanguage = 'zh-CN'): string {
  parseReviewUsage(usage);
  const { first, total } = usage;
  const firstInput = first.input + first.cacheRead + first.cacheWrite;
  const hit = firstInput === 0 ? reviewText(language, '无输入', 'no input') : `${(100 * first.cacheRead / firstInput).toFixed(1)}%`;
  const cost = (value: number) => (usage.priceKnown ? dollars(value) : reviewText(language, '未提供', 'unavailable'));
  const tokens = (value: number) => value.toLocaleString('en-US');
  return [
    reviewText(language, `${usage.turns} 个审查回合；首轮缓存命中 ${hit}。`, `${usage.turns} review turns; first-turn cache hit ${hit}.`), '',
    reviewText(language, '| 审查回合用量 | Token | 费用估算 |', '| Review usage | Tokens | Estimated cost |'), '| --- | ---: | ---: |',
    ...([
      ['普通输入', 'input'], ['缓存读取', 'cacheRead'], ['缓存写入', 'cacheWrite'], ['输出（含推理）', 'output'],
    ] as const).map(([label, key]) => `| ${reviewText(language, label, { input: 'Input', cacheRead: 'Cache read', cacheWrite: 'Cache write', output: 'Output (including reasoning)' }[key])} | ${tokens(total[key])} | ${cost(total.cost[key])} |`), '',
    reviewText(language, `首轮输入：普通 ${tokens(first.input)}；缓存读取 ${tokens(first.cacheRead)}；缓存写入 ${tokens(first.cacheWrite)}。`, `First-turn input: ${tokens(first.input)} uncached; ${tokens(first.cacheRead)} cache read; ${tokens(first.cacheWrite)} cache write.`),
    total.reasoning === undefined
      ? reviewText(language, '推理 Token：未提供。', 'Reasoning tokens: unavailable.')
      : reviewText(language, `推理 Token：${tokens(total.reasoning)}，已包含在输出中。`, `Reasoning tokens: ${tokens(total.reasoning)}, included in output.`),
    reviewText(language, '以上为审查回合统计；总费用采用 Action 汇总。', 'Usage covers review turns; total cost comes from the Action summary.'),
  ].join('\n');
}

// The Check stays with the commit and is queryable through the API, so it is the fixed source of run data for retrospectives; the PR body serves readers only.
// Operation counts are bounded by the result schema's item limits and carry no raw errors, so the text stays far below the Check output limit.
export function checkText({ footer, usage, coverage, result, operations, language = 'zh-CN' }: CheckRecord): string {
  const counts = (['succeeded', 'failed', 'blocked'] as const)
    .map(status => [status, operations.filter(item => item.status === status)] as const);
  const labels = language === 'en'
    ? { succeeded: 'Succeeded', failed: 'Failed', blocked: 'Blocked by a failed prerequisite' }
    : { succeeded: '成功', failed: '失败', blocked: '前置失败，未执行' };
  const statusCounts = result && threadStatuses
    .map(status => [statusLabelText(status, language), result.thread_updates.filter(item => item.status === status).length] as const)
    .filter(([, count]) => count)
    .map(([label, count]) => `${label} ${count}`)
    .join(reviewText(language, '，', ', '));
  return [
    ...(footer ? [reviewText(language, '## 运行', '## Run'), '', footer.links, '', footer.details, ''] : []),
    ...(result ? [reviewText(language, '## 审查结果', '## Review result'), '',
      reviewText(language, `新问题 ${result.comments.length} 条；历史问题状态变化 ${result.thread_updates.length} 条${statusCounts ? `（${statusCounts}）` : ''}。`,
        `${result.comments.length} new findings; ${result.thread_updates.length} historical status changes${statusCounts ? ` (${statusCounts})` : ''}.`), ''] : []),
    ...(coverage ? [reviewText(language, '## 覆盖', '## Coverage'), '',
      reviewText(language, `已审查 ${coverage.reviewed}/${coverage.total} 个文件；来源 PR 已审而未重复审查 ${coverage.sourceReviewed} 个。`, `Reviewed ${coverage.reviewed}/${coverage.total} files; ${coverage.sourceReviewed} already reviewed in source PRs.`), ''] : []),
    ...(usage ? [reviewText(language, '## 用量', '## Usage'), '', usageDetails(usage, language), ''] : []),
    reviewText(language, '## 发布操作', '## Publication operations'), '',
    counts.map(([status, items]) => `${labels[status]} ${items.length}`).join(reviewText(language, '；', '; ')) + reviewText(language, '。', '.'),
    ...counts.filter(([status]) => status !== 'succeeded').flatMap(([status, items]) =>
      items.map(item => `- ${labels[status]}${reviewText(language, '：', ': ')}${item.id}`)),
    '', reviewText(language, '错误详情见本次运行的 Actions 摘要与 `publication-report.json`。', 'See the Actions summary and `publication-report.json` for error details.'),
  ].join('\n');
}

export function renderFinding(comment: ReviewResult['comments'][number], language: ReviewLanguage = 'zh-CN'): string {
  return `> [!${findingLabels[comment.label].alert}]\n> **${findingLabelText(comment.label, language)}${reviewText(language, '：', ': ')}${comment.title}**\n\n${comment.body}`;
}

// Earlier findings' labels and titles come from the title line the publisher wrote, so the index and the discussion share one title.
function findingHeader(body: string) {
  const match = body.match(/^> \*\*([^*\n：:]+)[：:] ?([^\n]+)\*\*$/m);
  return match ? { label: findingLabelFromText(match[1]), displayLabel: match[1], title: match[2] } : undefined;
}

function rootText(body: string, language: ReviewLanguage) {
  const header = findingHeader(body);
  if (header) return `${header.label ? findingLabelText(header.label, language) : header.displayLabel}${reviewText(language, '：', ': ')}${header.title}`;
  const line = body.split('\n').map(item => item.replace(/^[>#*\s-]+|\*+$/g, '').trim())
    .find(item => item && !item.startsWith('<!--') && !item.startsWith('[!')) ?? reviewText(language, '讨论', 'Discussion');
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

// The finding index is deterministic: this round's new findings plus earlier open ones, with titles taken verbatim from the discussion.
export function summaryIndex({ result, findings, comments, allComments, threads, language }: {
  result: ReviewResult;
  findings: string[];
  comments: RenderedComment[];
  allComments: RenderedComment[];
  threads: RenderedThread[];
  language: ReviewLanguage;
}) {
  const groupNames = language === 'en'
    ? { fix: 'Changes needed', confirm: 'Confirmation needed', improve: 'Optional improvements' }
    : { fix: '需要修改', confirm: '需要你确认', improve: '可选改进' };
  const updates = new Map(result.thread_updates.map(update => [update.root_comment_id, update]));
  const resolved = new Map(threads.map(thread => [thread.comments.nodes[0]?.databaseId, thread.isResolved]));
  const marks = { resolved: '', severity_increased: '⚠️ ', reintroduced: '🔁 ' } as const;
  const items: Array<{ group: keyof typeof groupNames; rank: number; line: string }> = [];
  const add = (label: string | undefined, text: string, line: string) => {
    const known = label !== undefined && Object.hasOwn(findingLabels, label);
    items.push({
      group: known ? findingLabels[label as FindingLabel].group : 'fix',
      rank: known ? labelOrder.indexOf(label!) : labelOrder.length,
      line: `- ${line}${text}`,
    });
  };
  for (const comment of result.comments) {
    add(comment.label, `${findingLabelText(comment.label, language)}${reviewText(language, '：', ': ')}${comment.title}`, '🆕 ');
  }
  for (const root of comments) {
    if (root.in_reply_to_id != null || !root.body.includes(publicationTagPrefix) || findings.some(tag => root.body.includes(tag))) continue;
    const update = updates.get(root.id);
    if (update ? update.status === 'resolved' : resolved.get(root.id) !== false) continue;
    add(findingHeader(root.body)?.label, `${rootText(root.body, language)} · [${reviewText(language, '讨论', 'Discussion')}](${root.html_url})`, update ? marks[update.status] : '');
  }
  items.sort((a, b) => a.rank - b.rank);
  const closed = result.thread_updates.filter(update => update.status === 'resolved').map(update => {
    const root = allComments.find(item => item.id === update.root_comment_id);
    return `- ${root ? `${rootText(root.body, language)} · [${reviewText(language, '讨论', 'Discussion')}](${root.html_url})` : `${reviewText(language, '讨论', 'Discussion')} ${update.root_comment_id}`}`;
  });
  const sections: Array<[string, string[]]> = (Object.keys(groupNames) as Array<keyof typeof groupNames>)
    .map(group => [groupNames[group], items.filter(item => item.group === group).map(item => item.line)]);
  sections.push([reviewText(language, '本轮关闭', 'Resolved this round'), closed]);
  return {
    fix: items.filter(item => item.group === 'fix').length,
    confirm: items.filter(item => item.group === 'confirm').length,
    markdown: sections.filter(([, lines]) => lines.length)
      .map(([name, lines]) => `### ${name}\n\n${lines.join('\n')}`).join('\n\n'),
  };
}

// The index goes before "What was checked"; without that section in the model text it goes at the end.
export function placeIndex(body: string, index: string, language: ReviewLanguage): string {
  if (!index) return body;
  const lines = body.split('\n');
  const at = lines.findIndex(line => line.trim() === `### ${reportHeading(language, 'What was checked')}`);
  return at === -1 ? `${body}\n\n${index}` : [...lines.slice(0, at), index, '', ...lines.slice(at)].join('\n');
}

export function renderSummaryHeading(options: {
  fix: number;
  confirm: number;
  coverage?: CoverageCounts;
  language: ReviewLanguage;
}): string {
  const { fix, confirm, coverage, language } = options;
  const pending = coverage ? coverage.total - coverage.reviewed : 0;
  return reviewText(language, '## 自动审查：', '## Automated review: ') + [
    ...(pending ? [reviewText(language, `未审完（已审 ${coverage!.reviewed}/${coverage!.total} 个文件）`, `Incomplete (${coverage!.reviewed}/${coverage!.total} files reviewed)`)] : []),
    ...(fix ? [reviewText(language, `${fix} 个问题需要修改`, `${fix} ${fix === 1 ? 'finding' : 'findings'} to address`)] : []),
    ...(confirm ? [reviewText(language, `${confirm} 项需要你确认`, `${confirm} ${confirm === 1 ? 'decision needs' : 'decisions need'} confirmation`)] : []),
    ...(fix || confirm ? [] : [reviewText(language, pending ? '已审部分没有需要处理的问题' : '没有需要处理的问题', pending ? 'No actionable findings in reviewed files' : 'No actionable findings')]),
  ].join(reviewText(language, '，', '; '));
}

export function renderSummaryScope(options: {
  expectedHeadSha: string;
  previousHeadSha?: string;
  coverage?: CoverageCounts;
  language: ReviewLanguage;
}): string {
  const { expectedHeadSha, previousHeadSha, coverage, language } = options;
  return [
    reviewText(language, `审至 ${shortSha(expectedHeadSha)}${previousHeadSha && previousHeadSha !== expectedHeadSha ? `（上次 ${shortSha(previousHeadSha)}）` : ''}`,
      `Reviewed through ${shortSha(expectedHeadSha)}${previousHeadSha && previousHeadSha !== expectedHeadSha ? ` (previous ${shortSha(previousHeadSha)})` : ''}`),
    ...(coverage ? [reviewText(language, `已审 ${coverage.reviewed}/${coverage.total} 个文件${coverage.sourceReviewed
      ? `（其中 ${coverage.sourceReviewed} 个由来源 PR 审过）` : ''}`, `Reviewed ${coverage.reviewed}/${coverage.total} files${coverage.sourceReviewed ? ` (${coverage.sourceReviewed} from source PRs)` : ''}`)] : []),
  ].join(' · ');
}

export function renderIncompletePublicationNotice(failedCount: number, language: ReviewLanguage): string {
  if (!failedCount) return '';
  return reviewText(
    language,
    `> [!WARNING]\n> 发布未全部完成：${failedCount} 项操作失败或因前置失败未执行。下文是审查判断，不能据此认定问题已发布或讨论已关闭；实际执行结果见 Check 详情。`,
    `> [!WARNING]\n> Publication is incomplete: ${failedCount} operations failed or were blocked. The review below does not prove that findings were posted or discussions resolved; see the Check for actual results.`,
  );
}

export function renderCollapsedSummary(body: string, expectedHeadSha: string, reviewUrl: string, language: ReviewLanguage): string {
  const [first, heading, ...rest] = body.split('\n');
  return [
    first,
    reviewText(language, `> 已被[${shortSha(expectedHeadSha)} 的审查](${reviewUrl})取代。`, `> Superseded by the [review of ${shortSha(expectedHeadSha)}](${reviewUrl}).`) + supersededMarker,
    '',
    `<details><summary>${reviewText(language, '原总评：', 'Previous review: ')}${heading.replace(/^## /, '')}</summary>`,
    '',
    heading,
    ...rest,
    '',
    '</details>',
  ].join('\n');
}

// Coverage gaps come from trusted file progress, not model text; every unreviewed file is listed so readers need not open the workspace.
export function coverageNotice(pending: string[], total: number, language: ReviewLanguage = 'zh-CN'): string {
  if (!pending.length) return '';
  return [
    '> [!WARNING]',
    reviewText(language, `> 本轮在时间预算内只完成了部分审查：已覆盖 ${total - pending.length}/${total} 个文件，下列 ${pending.length} 个文件尚未审查，本轮结论不涵盖它们。在 PR 评论区发起新的评论请求（thread 内回复不续审）会接着审查剩余文件，若期间有新提交，只有直接变化的文件需要重新审查；评论续审不会重新评定该提交的 \`Agentic Review / audit\` 门禁；需要继续自动审查时，请为同一快照发起新的 workflow_dispatch，重跑当前运行可能使已保存工作稿不可读取。`,
      `> This review covered ${total - pending.length}/${total} files within the time budget. The ${pending.length} files below remain unreviewed and are outside these conclusions. A new PR comment request can continue the review; a reply inside a thread cannot. If new commits arrive, only directly changed files need to be reviewed again. A comment continuation does not update this commit's \`Agentic Review / audit\` Check. To continue the automatic audit, start a fresh workflow dispatch on the same snapshot; rerunning this run can make its saved artifacts inaccessible.`),
    '',
    `<details><summary>${reviewText(language, `未审查文件（${pending.length}）`, `Unreviewed files (${pending.length})`)}</summary>`,
    '',
    ...pending.map((file) => `- \`${file}\``),
    '',
    '</details>',
  ].join('\n');
}
