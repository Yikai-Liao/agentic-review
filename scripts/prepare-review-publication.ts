import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { inventoryDigest, parseReviewProgress } from './review-coverage.ts';
import { isMainModule, requiredEnv } from './review-protocol.ts';
import { buildReviewRequest, persistReviewCoverage } from './review-request.ts';

// After the agent ends, assemble the pre-sealed context and agent progress into a history record.
// Full coverage is not required: failed or interrupted reviews must still leave a recoverable scope.
export async function main() {
  const context = await readFile(requiredEnv('REVIEW_CONTEXT_PATH'), 'utf8');
  if (createHash('sha256').update(context).digest('hex') !== requiredEnv('REVIEW_CONTEXT_DIGEST')) {
    throw new Error('Review context does not match the trusted preparation digest');
  }
  // Verify and parse the same bytes so a mutable file is never reread after verification.
  const coverage = parseReviewProgress(JSON.parse(context), JSON.parse(await readFile(requiredEnv('REVIEW_PROGRESS_PATH'), 'utf8')));
  const request = buildReviewRequest({
    source: requiredEnv('REVIEW_TRIGGER_SOURCE'),
    commentId: process.env.REVIEW_COMMENT_ID,
    rootCommentId: process.env.REVIEW_COMMENT_ROOT_ID,
    text: process.env.REVIEW_COMMENT_BODY,
    repository: requiredEnv('REPOSITORY'),
    pullNumber: Number(requiredEnv('PULL_NUMBER')),
    baseSha: requiredEnv('BASE_SHA'),
    headSha: requiredEnv('HEAD_SHA'),
    comparisonStart: requiredEnv('REVIEW_COMPARISON_START'),
    runId: requiredEnv('REVIEW_RUN_ID'),
    runAttempt: requiredEnv('REVIEW_RUN_ATTEMPT'),
    now: coverage.request.requested_at,
  });
  // Both sides come from the trusted workflow; identity fields copied by the model are neither compared nor used.
  if (!isDeepStrictEqual(coverage.request, request)) throw new Error('Sealed review context does not match workflow inputs');
  if (inventoryDigest(coverage.ledger.map((entry) => entry.path)) !== requiredEnv('REVIEW_INVENTORY_DIGEST')) throw new Error('Coverage does not match trusted change inventory');
  await persistReviewCoverage(requiredEnv('REVIEW_COVERAGE_PATH'), coverage);
}

if (isMainModule(import.meta.url)) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
