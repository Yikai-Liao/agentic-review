import { defaultGithubApi, githubPaginate, githubRequest } from './github-api.ts';
import { isRecord, parsePrWorkspaceArtifactName } from './review-protocol.ts';

type ReviewWorkspace = {
  artifactId: string;
  runId: string;
  runAttempt: string;
  source: string;
  published: boolean;
  createdAt: string;
};

export async function findLatestReviewWorkspace(options: {
  repositoryId: string;
  pullNumber: string;
  controlRepository: string;
  token: string;
  currentRun?: string;
  api?: string;
  fetchImpl?: typeof fetch;
  accept?: (workspace: ReviewWorkspace) => boolean | Promise<boolean>;
}) {
  const api = options.api ?? defaultGithubApi;
  const candidates: ReviewWorkspace[] = [];
  await githubPaginate<unknown>(async (page) => {
    const body = await githubRequest<unknown>({
      url: `${api}/repos/${options.controlRepository}/actions/artifacts?per_page=100&page=${page}`,
      token: options.token,
      fetchImpl: options.fetchImpl,
      errorLabel: 'GitHub request workspace lookup failed',
    });
    if (!isRecord(body) || !Array.isArray(body.artifacts)) {
      throw new Error('Invalid GitHub request workspace response');
    }
    for (const artifact of body.artifacts) {
      if (!isRecord(artifact) || typeof artifact.name !== 'string' || typeof artifact.id !== 'number' || typeof artifact.expired !== 'boolean') {
        throw new Error('Invalid GitHub request workspace response');
      }
      if (artifact.expired) continue;
      const parsed = parsePrWorkspaceArtifactName(artifact.name, options.repositoryId, options.pullNumber);
      if (!parsed || `${parsed.runId}:${parsed.runAttempt}` === options.currentRun) continue;
      candidates.push({
        artifactId: String(artifact.id),
        runId: parsed.runId,
        runAttempt: parsed.runAttempt,
        source: parsed.source,
        published: parsed.published,
        createdAt: typeof artifact.created_at === 'string' ? artifact.created_at : '',
      });
    }
    return body.artifacts;
  });
  candidates.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || Number(b.runId) - Number(a.runId));
  for (const candidate of candidates) if (!options.accept || await options.accept(candidate)) return candidate;
  return null;
}
