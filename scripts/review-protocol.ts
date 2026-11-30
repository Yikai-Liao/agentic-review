import { pathToFileURL } from 'node:url';

// Single source of truth for central review identifiers, validation primitives,
// GitHub Check external_id parsing, workspace artifact naming, and CLI entrypoint guards.

export const shaPattern = /^[0-9a-f]{40}$/;
export const repositoryPattern = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
export const auditCheckName = 'Agentic Review / audit';
export const reviewSources = ['automatic', 'pr_comment', 'thread'] as const;
export type ReviewSource = (typeof reviewSources)[number];

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export function isMainModule(metaUrl: string): boolean {
  return Boolean(process.argv[1]) && metaUrl === pathToFileURL(process.argv[1]).href;
}

export type ReviewCheckIdentity = {
  repositoryId: string;
  pullNumber: string;
  baseSha: string;
  headSha: string;
  source: string;
  runId: string;
  runAttempt: string;
};

// Format written by the trusted workflow: repositoryId:pullNumber:baseSha:headSha:source:runId:runAttempt.
export function parseReviewCheckExternalId(externalId: unknown): ReviewCheckIdentity | null {
  const parts = typeof externalId === 'string' ? externalId.split(':') : [];
  if (parts.length !== 7
    || !/^[0-9]+$/.test(parts[0]!)
    || !/^[0-9]+$/.test(parts[1]!)
    || !parts[2]
    || !parts[3]
    || !parts[4]
    || !/^[0-9]+$/.test(parts[5]!)
    || !/^[0-9]+$/.test(parts[6]!)) {
    return null;
  }
  return {
    repositoryId: parts[0]!,
    pullNumber: parts[1]!,
    baseSha: parts[2]!,
    headSha: parts[3]!,
    source: parts[4]!,
    runId: parts[5]!,
    runAttempt: parts[6]!,
  };
}

export function matchAutomaticCheckRun(
  externalId: unknown,
  filter: { repositoryId: string; pullNumber: string; headSha: string; baseSha?: string },
): { id: string; attempt: string; baseSha: string } | null {
  const parsed = parseReviewCheckExternalId(externalId);
  if (!parsed
    || parsed.source !== 'automatic'
    || parsed.repositoryId !== filter.repositoryId
    || parsed.pullNumber !== filter.pullNumber
    || parsed.headSha !== filter.headSha
    || (filter.baseSha !== undefined && parsed.baseSha !== filter.baseSha)) {
    return null;
  }
  return { id: parsed.runId, attempt: parsed.runAttempt, baseSha: parsed.baseSha };
}

export function workspaceArtifactName(options: {
  published: boolean;
  repositoryId: string;
  pullNumber: string;
  source: string;
  runId: string;
  runAttempt: string;
}): string {
  const prefix = options.published ? 'review-completed-workspace' : 'review-workspace';
  return `${prefix}-${options.repositoryId}-${options.pullNumber}-${options.source}-${options.runId}-${options.runAttempt}`;
}

export function parsePrWorkspaceArtifactName(
  name: string,
  repositoryId: string,
  pullNumber: string,
): { published: boolean; source: 'automatic' | 'pr_comment'; runId: string; runAttempt: string } | null {
  const completedPrefix = `review-completed-workspace-${repositoryId}-${pullNumber}-`;
  const draftPrefix = `review-workspace-${repositoryId}-${pullNumber}-`;
  const published = name.startsWith(completedPrefix);
  const prefix = published ? completedPrefix : name.startsWith(draftPrefix) ? draftPrefix : null;
  if (!prefix) return null;
  const parts = name.slice(prefix.length).split('-');
  if (parts.length !== 3) return null;
  const [source, runId, runAttempt] = parts;
  if ((source !== 'automatic' && source !== 'pr_comment') || !/^\d+$/.test(runId!) || !/^\d+$/.test(runAttempt!)) {
    return null;
  }
  return { published, source, runId: runId!, runAttempt: runAttempt! };
}
