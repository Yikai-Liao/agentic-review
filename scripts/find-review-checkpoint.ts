import {
  auditCheckName,
  isRecord,
  matchAutomaticCheckRun,
  repositoryPattern,
  shaPattern,
  workspaceArtifactName,
} from './review-protocol.ts';
import {
  defaultGithubApi,
  githubGraphqlRepository,
  githubHeaders,
  githubPaginate,
  githubRequest,
} from './github-api.ts';
import { gitHeadCommits, gitMergeBase } from './git.ts';

const batchSize = 100;

type Checkpoint = { headSha: string; runId: string };

type FindOptions = {
  commits: string[];
  repository: string;
  repositoryId: string;
  pullNumber: string;
  baseSha: string;
  appSlug: string;
  token: string;
  graphql?: string;
  fetchImpl?: typeof fetch;
};

type WorkspaceArtifactOptions = {
  repository: string;
  repositoryId: string;
  pullNumber: string;
  source: 'automatic';
  runId: string;
  runAttempt: string;
  token: string;
  api?: string;
  fetchImpl?: typeof fetch;
};

type RecordValue = Record<string, unknown>;
type AutomaticReviewOptions = Omit<FindOptions, 'commits' | 'graphql'> & { headSha: string; api?: string };

// Check identity owns target-snapshot matching for admission and artifact recovery alike.
export async function findAutomaticReviewAttempts({
  repository, repositoryId, pullNumber, baseSha, headSha, appSlug, token,
  api = defaultGithubApi, fetchImpl = fetch,
}: AutomaticReviewOptions) {
  const checks = await githubPaginate<unknown>(async (page) => {
    const query = new URLSearchParams({ check_name: auditCheckName, filter: 'all', per_page: '100', page: String(page) });
    const body = await githubRequest<unknown>({
      url: `${api}/repos/${repository}/commits/${headSha}/check-runs?${query}`,
      token,
      fetchImpl,
      errorLabel: 'GitHub audit check lookup failed',
    });
    if (!isRecord(body) || !Array.isArray(body.check_runs)) throw new Error('Invalid GitHub audit check response');
    return body.check_runs;
  });
  const candidates: Array<{
    checkId: number;
    run: NonNullable<ReturnType<typeof matchAutomaticCheckRun>>;
    published: boolean;
    complete: boolean;
  }> = [];
  for (const check of checks) {
    if (!isRecord(check)) throw new Error('Invalid GitHub audit check response');
    if (check.name !== auditCheckName || !isRecord(check.app) || check.app.slug !== appSlug) continue;
    const run = matchAutomaticCheckRun(check.external_id, { repositoryId, pullNumber, headSha, baseSha });
    if (!run) continue;
    if (typeof check.id !== 'number' || !Number.isSafeInteger(check.id) || check.id < 1) {
      throw new Error('Invalid GitHub audit check identity');
    }
    const complete = check.status === 'completed' && check.conclusion === 'success';
    candidates.push({
      checkId: check.id,
      run,
      complete,
      published: complete || (check.status === 'completed' && check.conclusion === 'action_required'),
    });
  }
  // Publication rejects superseded runs; Check creation order selects the latest delivered attempt, as in latestAutomaticRun.
  return candidates.sort((a, b) => b.checkId - a.checkId);
}

export async function findPublishedAutomaticReview({
  source, runAttempt, repository, repositoryId, pullNumber, baseSha, headSha, appSlug, token,
  controlRepository, controlSha, controlToken, api = defaultGithubApi, fetchImpl = fetch,
}: AutomaticReviewOptions & {
  source: string;
  runAttempt: string;
  controlRepository: string;
  controlSha: string;
  controlToken: string;
}) {
  // An explicit rerun requests a new assessment; fresh dispatches skip only a matching complete publication.
  if (source !== 'automatic' || runAttempt !== '1') return null;
  const candidates = await findAutomaticReviewAttempts({
    repository, repositoryId, pullNumber, baseSha, headSha, appSlug, token, api, fetchImpl,
  });
  if (!candidates.some(candidate => candidate.complete)) return null;
  for (const { run, complete, published } of candidates) {
    const attempt = await fetchImpl(`${api}/repos/${controlRepository}/actions/runs/${run.id}/attempts/${run.attempt}`, {
      headers: githubHeaders(controlToken),
    });
    // A deleted, unpublished attempt has no saved work to supersede an earlier publication.
    if (attempt.status === 404 && !published) continue;
    if (!attempt.ok) throw new Error(`GitHub review run lookup failed: ${attempt.status}`);
    const record: unknown = await attempt.json();
    if (!isRecord(record) || typeof record.head_sha !== 'string' || !shaPattern.test(record.head_sha)) {
      throw new Error('Invalid GitHub review run response');
    }
    if (record.head_sha !== controlSha) continue;
    if (published) return complete ? run : null;
    // Publication and archiving precede Check completion; a failed Check update must not hide saved work.
    if (await findReviewWorkspaceArtifact({
      repository: controlRepository, repositoryId, pullNumber, source: 'automatic',
      runId: run.id, runAttempt: run.attempt, token: controlToken, api, fetchImpl,
    })) return null;
  }
  return null;
}

// runs limits successful records per suite; when several PRs share one head, the target PR's record may fall after the first 10.
export function checkpointQuery(count: number, runs = 10) {
  const oids = Array.from({ length: count }, (_, index) => `$oid${index}: GitObjectID!`).join(', ');
  const commits = Array.from(
    { length: count },
    (_, index) => `c${index}: object(oid: $oid${index}) { ...Checkpoint }`,
  ).join('\n');
  return `
query Checkpoints($owner: String!, $name: String!, ${oids}) {
  repository(owner: $owner, name: $name) {
    ${commits}
  }
}
fragment Checkpoint on Commit {
  oid
  checkSuites(first: 100, filterBy: { checkName: "${auditCheckName}" }) {
    nodes {
      app { slug }
      checkRuns(first: ${runs}, filterBy: {
        checkName: "${auditCheckName}",
        checkType: ALL,
        statuses: [COMPLETED],
        conclusions: [SUCCESS]
      }) {
        nodes { name externalId status conclusion }
      }
    }
  }
}`;
}

// Without baseSha the comparison base is unrestricted: a source PR's base differs from the current PR, so only a completed automatic review on its head is required.
export function reviewedRunId(
  commit: RecordValue,
  sha: string,
  repositoryId: string,
  pullNumber: string,
  baseSha: string | undefined,
  appSlug: string,
) {
  const check = reviewedCheck(commit, sha, repositoryId, pullNumber, baseSha, appSlug);
  return check ? check.runId : null;
}

// Returns the latest matching successful review and its base at review time; GraphQL returns records newest first.
export function reviewedCheck(
  commit: RecordValue,
  sha: string,
  repositoryId: string,
  pullNumber: string,
  baseSha: string | undefined,
  appSlug: string,
) {
  const checkSuites = commit.checkSuites;
  if (commit.oid !== sha || !isRecord(checkSuites) || !Array.isArray(checkSuites.nodes)) {
    throw new Error('Invalid GitHub GraphQL checkpoint response');
  }

  for (const suite of checkSuites.nodes) {
    if (!isRecord(suite) || !isRecord(suite.checkRuns) || !Array.isArray(suite.checkRuns.nodes)) {
      throw new Error('Invalid GitHub GraphQL checkpoint response');
    }
    if (!isRecord(suite.app) || suite.app.slug !== appSlug) continue;

    for (const check of suite.checkRuns.nodes) {
      if (!isRecord(check)) throw new Error('Invalid GitHub GraphQL checkpoint response');
      if (check.name !== auditCheckName || check.status !== 'COMPLETED' || check.conclusion !== 'SUCCESS') continue;
      const run = matchAutomaticCheckRun(check.externalId, { repositoryId, pullNumber, headSha: sha, baseSha });
      if (run) return { runId: `${run.id}:${run.attempt}`, baseSha: run.baseSha };
    }
  }
  return null;
}

export async function findReviewCheckpoint({
  commits, repository, repositoryId, pullNumber, baseSha, appSlug, token,
  graphql, fetchImpl = fetch,
}: FindOptions) {
  const [owner, name] = repository.split('/');
  for (let offset = 0; offset < commits.length; offset += batchSize) {
    const batch = commits.slice(offset, offset + batchSize);
    const variables: Record<string, string> = { owner, name };
    batch.forEach((commit, index) => { variables[`oid${index}`] = commit; });
    const repo = await githubGraphqlRepository({
      graphql,
      token,
      query: checkpointQuery(batch.length),
      variables,
      fetchImpl,
      label: 'checkpoint',
    });
    for (const [index, sha] of batch.entries()) {
      const commit = repo[`c${index}`];
      if (!isRecord(commit)) throw new Error('Invalid GitHub GraphQL checkpoint response');
      const runId = reviewedRunId(commit, sha, repositoryId, pullNumber, baseSha, appSlug);
      if (runId) return { headSha: sha, runId } satisfies Checkpoint;
    }
  }
  return null;
}

export async function findReviewWorkspaceArtifact({
  repository, repositoryId, pullNumber, source, runId, runAttempt, token,
  api = defaultGithubApi, fetchImpl = fetch,
}: WorkspaceArtifactOptions) {
  const body = await githubRequest<unknown>({
    url: `${api}/repos/${repository}/actions/runs/${runId}/artifacts?per_page=100`,
    token,
    fetchImpl,
    errorLabel: 'GitHub artifact lookup failed',
  });
  if (!isRecord(body) || !Array.isArray(body.artifacts)) {
    throw new Error('Invalid GitHub artifact response');
  }
  for (const item of body.artifacts) {
    if (!isRecord(item)
      || typeof item.id !== 'number' || !Number.isSafeInteger(item.id) || item.id < 1
      || typeof item.name !== 'string' || typeof item.expired !== 'boolean') {
      throw new Error('Invalid GitHub artifact response');
    }
  }
  const name = workspaceArtifactName({ published: true, repositoryId, pullNumber, source, runId, runAttempt });
  const artifact = body.artifacts.find((item) => item.name === name && !item.expired);
  if (!artifact) return null;
  return String(artifact.id);
}

export async function findReviewWorkspaceArtifactSafely(
  options: WorkspaceArtifactOptions,
  warn = console.warn,
) {
  try {
    return await findReviewWorkspaceArtifact(options);
  } catch (error) {
    warn(`Previous review workspace lookup skipped: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export async function findReviewCheckpointSafely(options: FindOptions, warn = console.warn) {
  try {
    return await findReviewCheckpoint(options);
  } catch (error) {
    warn(`Review checkpoint lookup skipped: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export type ResolveCheckpointOptions = {
  targetPath: string;
  commits?: string[];
  repository: string;
  repositoryId: string;
  pullNumber: string;
  baseSha: string;
  headSha: string;
  appSlug: string;
  token: string;
  controlRepository: string;
  controlToken: string;
  graphql?: string;
  api?: string;
  fetchImpl?: typeof fetch;
};

export async function resolveReviewCheckpoint({
  targetPath,
  commits: providedCommits,
  repository,
  repositoryId,
  pullNumber,
  baseSha,
  headSha,
  appSlug,
  token,
  controlRepository,
  controlToken,
  graphql,
  api,
  fetchImpl,
}: ResolveCheckpointOptions) {
  if (!repositoryPattern.test(repository)
    || !/^[0-9]+$/.test(repositoryId)
    || !/^[0-9]+$/.test(pullNumber)
    || !shaPattern.test(baseSha)
    || !shaPattern.test(headSha)
    || !/^[A-Za-z0-9-]+$/.test(appSlug)
    || !repositoryPattern.test(controlRepository)) {
    throw new Error('Invalid review checkpoint environment');
  }

  const commits = providedCommits ?? await gitHeadCommits(targetPath, await gitMergeBase(targetPath, baseSha, headSha), headSha);
  // Candidates are all ancestors of the current head; a merge's net change (including conflict resolution) still enters the focus diff.
  // This round's Check on the same head exists before the query; query ALL so LATEST cannot hide older successful records.
  // Unchanged completions may carry over; the agent reopens indirect impact along the increment as needed.
  let checkpoint = await findReviewCheckpointSafely({
    commits,
    repository,
    repositoryId,
    pullNumber,
    baseSha,
    appSlug,
    token,
    graphql,
    fetchImpl,
  });
  const [checkpointRunId, checkpointRunAttempt] = checkpoint?.runId.split(':') ?? [];
  const artifactId = checkpoint
    ? await findReviewWorkspaceArtifactSafely({
      repository: controlRepository,
      repositoryId,
      pullNumber,
      source: 'automatic',
      runId: checkpointRunId!,
      runAttempt: checkpointRunAttempt!,
      token: controlToken,
      api,
      fetchImpl,
    })
    : null;
  if (!artifactId) checkpoint = null;
  return checkpoint ? { headSha: checkpoint.headSha, runId: checkpointRunId!, runAttempt: checkpointRunAttempt!, artifactId: artifactId! } : null;
}
