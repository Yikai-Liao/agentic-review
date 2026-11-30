import { pathToFileURL } from 'node:url';

export const shaPattern = /^[0-9a-f]{40}$/;
export const repositoryPattern = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
export const auditCheckName = 'Agentic Review / audit';
export const reviewSources = ['automatic', 'pr_comment', 'thread'] as const;
export type ReviewSource = (typeof reviewSources)[number];

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export const isMainModule = (metaUrl: string) =>
  Boolean(process.argv[1]) && metaUrl === pathToFileURL(process.argv[1]).href;

// Check external_id format written by the trusted workflow: repositoryId:pullNumber:baseSha:headSha:source:runId:runAttempt.
export function matchAutomaticCheckRun(
  externalId: unknown,
  filter: { repositoryId: string; pullNumber: string; headSha: string; baseSha?: string },
): { id: string; attempt: string; baseSha: string } | null {
  const parts = typeof externalId === 'string' ? externalId.split(':') : [];
  if (parts.length !== 7 || parts[0] !== filter.repositoryId || parts[1] !== filter.pullNumber
    || !parts[2] || (filter.baseSha !== undefined && parts[2] !== filter.baseSha)
    || parts[3] !== filter.headSha || parts[4] !== 'automatic'
    || !/^[0-9]+$/.test(parts[5]!) || !/^[0-9]+$/.test(parts[6]!)) return null;
  return { id: parts[5]!, attempt: parts[6]!, baseSha: parts[2]! };
}

export function workspaceArtifactName(options: {
  published: boolean; repositoryId: string; pullNumber: string; source: string; runId: string; runAttempt: string;
}): string {
  return `${options.published ? 'review-completed-workspace' : 'review-workspace'}-${options.repositoryId}-${options.pullNumber}-${options.source}-${options.runId}-${options.runAttempt}`;
}

export function parsePrWorkspaceArtifactName(
  name: string, repositoryId: string, pullNumber: string,
): { published: boolean; source: 'automatic' | 'pr_comment'; runId: string; runAttempt: string } | null {
  const completed = `review-completed-workspace-${repositoryId}-${pullNumber}-`;
  const draft = `review-workspace-${repositoryId}-${pullNumber}-`;
  const published = name.startsWith(completed);
  const prefix = published ? completed : name.startsWith(draft) ? draft : null;
  if (!prefix) return null;
  const parts = name.slice(prefix.length).split('-');
  const [source, runId, runAttempt] = parts;
  if (parts.length !== 3 || (source !== 'automatic' && source !== 'pr_comment')
    || !/^\d+$/.test(runId!) || !/^\d+$/.test(runAttempt!)) return null;
  return { published, source, runId: runId!, runAttempt: runAttempt! };
}
