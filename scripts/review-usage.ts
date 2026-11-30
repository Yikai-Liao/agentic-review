export const reviewMetadataStart = '<!-- agentic-review:run-metadata -->';
export const reviewMetadataEnd = '<!-- /agentic-review:run-metadata -->';

const tokenKeys = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const;
const costKeys = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const;

export type ModelUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
};

// priceKnown false means the model has no catalog price; cost fields are 0 but that does not mean free.
export type ReviewUsage = { turns: number; priceKnown: boolean; first: ModelUsage; total: ModelUsage };

export function parseReviewUsage(value: unknown): ReviewUsage {
  const summary = value as ReviewUsage | null;
  if (!summary || !Number.isSafeInteger(summary.turns) || summary.turns < 1) throw new Error('Invalid review usage');
  if (typeof summary.priceKnown !== 'boolean') throw new Error('Invalid review price state');
  for (const usage of [summary.first, summary.total]) {
    if (!usage) throw new Error('Missing review usage');
    for (const key of tokenKeys) {
      if (!Number.isSafeInteger(usage[key]) || usage[key] < 0) throw new Error('Invalid review token usage');
    }
    if (usage.reasoning !== undefined && (!Number.isSafeInteger(usage.reasoning) || usage.reasoning < 0 || usage.reasoning > usage.output)) {
      throw new Error('Invalid review reasoning usage');
    }
    for (const key of costKeys) {
      if (!Number.isFinite(usage.cost?.[key]) || usage.cost[key] < 0) throw new Error('Invalid review usage cost');
    }
  }
  return summary;
}

export function accumulateReviewUsage(
  previous: ReviewUsage | undefined,
  turn: ModelUsage,
  priceKnown: boolean,
): ReviewUsage {
  const usage = structuredClone(turn);
  if (!previous) {
    return parseReviewUsage({ turns: 1, priceKnown, first: usage, total: structuredClone(usage) });
  }
  const total = structuredClone(previous.total);
  for (const key of tokenKeys) total[key] += usage[key];
  // Some providers do not report reasoning separately; keep it unknown rather than zero.
  total.reasoning = total.reasoning === undefined || usage.reasoning === undefined
    ? undefined
    : total.reasoning + usage.reasoning;
  for (const key of costKeys) total.cost[key] += usage.cost[key];
  return parseReviewUsage({
    turns: previous.turns + 1,
    priceKnown: previous.priceKnown,
    first: previous.first,
    total,
  });
}
