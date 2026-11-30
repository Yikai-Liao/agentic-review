import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gitHeadCommits, gitMergeBase } from './git.ts';
import { githubGraphqlRepository } from './github-api.ts';
import { isMainModule, isRecord, repositoryPattern, shaPattern } from './review-protocol.ts';

const batchSize = 100;

type Association = {
  repository: string;
  number: number;
  title: string;
  url: string;
};

type AssociationIndex = {
  pull_requests: Association[];
  issues: Association[];
};

type ListOptions = {
  commits: string[];
  repository: string;
  pullNumber: number;
  token: string;
  graphql?: string;
  fetchImpl?: typeof fetch;
};

function compare(left: Association, right: Association) {
  if (left.repository !== right.repository) return left.repository < right.repository ? -1 : 1;
  return left.number - right.number;
}

function parseAssociation(value: unknown, kind: 'pull request' | 'issue'): Association {
  if (!isRecord(value)
    || !Number.isSafeInteger(value.number) || (value.number as number) < 1
    || typeof value.title !== 'string'
    || typeof value.url !== 'string'
    || !isRecord(value.repository)
    || typeof value.repository.nameWithOwner !== 'string'
    || !repositoryPattern.test(value.repository.nameWithOwner)) {
    throw new Error(`Invalid GitHub ${kind} association`);
  }
  return {
    repository: value.repository.nameWithOwner,
    number: value.number as number,
    title: value.title,
    url: value.url,
  };
}

function pullRequestQuery(count: number) {
  const variables = Array.from(
    { length: count },
    (_, index) => `$oid${index}: GitObjectID!, $after${index}: String`,
  ).join(', ');
  const commits = Array.from(
    { length: count },
    (_, index) => `c${index}: object(oid: $oid${index}) {
      ... on Commit {
        oid
        associatedPullRequests(first: 100, after: $after${index}) {
          nodes { number title url repository { nameWithOwner } }
          pageInfo { hasNextPage endCursor }
        }
      }
    }`,
  ).join('\n');
  return `
query AssociatedPullRequests($owner: String!, $name: String!, ${variables}) {
  repository(owner: $owner, name: $name) {
    ${commits}
  }
}`;
}

const issueQuery = `
query AssociatedIssues($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 100, after: $after) {
        nodes { number title url repository { nameWithOwner } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

export async function listReviewAssociations({
  commits,
  repository,
  pullNumber,
  token,
  graphql,
  fetchImpl = fetch,
}: ListOptions): Promise<AssociationIndex> {
  const [owner, name] = repository.split('/');
  const pullRequests = new Map<string, Association>();
  for (let offset = 0; offset < commits.length; offset += batchSize) {
    const batch = commits.slice(offset, offset + batchSize);
    let pending = batch.map((sha) => ({ sha, after: null as string | null }));
    while (pending.length) {
      const variables: Record<string, string | null> = { owner, name };
      pending.forEach((entry, queryIndex) => {
        variables[`oid${queryIndex}`] = entry.sha;
        variables[`after${queryIndex}`] = entry.after;
      });
      const result = await githubGraphqlRepository({
        graphql,
        token,
        query: pullRequestQuery(pending.length),
        variables,
        fetchImpl,
        label: 'association',
      });
      const nextPending: typeof pending = [];

      for (const [queryIndex, entry] of pending.entries()) {
        const commit = result[`c${queryIndex}`];
        if (!isRecord(commit) || commit.oid !== entry.sha || !isRecord(commit.associatedPullRequests)
          || !Array.isArray(commit.associatedPullRequests.nodes)
          || !isRecord(commit.associatedPullRequests.pageInfo)
          || typeof commit.associatedPullRequests.pageInfo.hasNextPage !== 'boolean'
          || (commit.associatedPullRequests.pageInfo.hasNextPage
            && typeof commit.associatedPullRequests.pageInfo.endCursor !== 'string')) {
          throw new Error('Invalid GitHub GraphQL association response');
        }
        for (const value of commit.associatedPullRequests.nodes) {
          const association = parseAssociation(value, 'pull request');
          if (association.repository === repository && association.number === pullNumber) continue;
          pullRequests.set(`${association.repository}#${association.number}`, association);
        }
        if (commit.associatedPullRequests.pageInfo.hasNextPage) {
          nextPending.push({
            ...entry,
            after: commit.associatedPullRequests.pageInfo.endCursor as string,
          });
        }
      }
      pending = nextPending;
    }
  }

  const issues = new Map<string, Association>();
  let after: string | null = null;
  do {
    const result = await githubGraphqlRepository({
      graphql,
      token,
      query: issueQuery,
      variables: { owner, name, number: pullNumber, after },
      fetchImpl,
      label: 'association',
    });
    if (!isRecord(result.pullRequest) || !isRecord(result.pullRequest.closingIssuesReferences)) {
      throw new Error('Invalid GitHub GraphQL association response');
    }
    const { nodes, pageInfo } = result.pullRequest.closingIssuesReferences;
    if (!Array.isArray(nodes) || !isRecord(pageInfo)
      || typeof pageInfo.hasNextPage !== 'boolean'
      || (pageInfo.hasNextPage && typeof pageInfo.endCursor !== 'string')) {
      throw new Error('Invalid GitHub GraphQL association response');
    }
    for (const value of nodes) {
      const association = parseAssociation(value, 'issue');
      issues.set(`${association.repository}#${association.number}`, association);
    }
    after = pageInfo.hasNextPage ? pageInfo.endCursor as string : null;
  } while (after);

  return {
    pull_requests: [...pullRequests.values()].sort(compare),
    issues: [...issues.values()].sort(compare),
  };
}

export async function main() {
  const {
    REVIEW_TARGET_PATH: targetPath,
    REVIEW_REPOSITORY: repository,
    REVIEW_PULL_NUMBER: pullNumberValue,
    REVIEW_BASE_SHA: baseSha,
    REVIEW_HEAD_SHA: headSha,
    REVIEW_ASSOCIATIONS_PATH: output,
    GH_TOKEN: token,
    GITHUB_GRAPHQL_URL: graphql,
  } = process.env;
  if (!targetPath || !repository || !pullNumberValue || !baseSha || !headSha || !output || !token) {
    throw new Error('Missing review association environment');
  }
  const pullNumber = Number(pullNumberValue);
  if (!path.isAbsolute(targetPath) || !path.isAbsolute(output)
    || !repositoryPattern.test(repository)
    || !Number.isSafeInteger(pullNumber) || pullNumber < 1
    || !shaPattern.test(baseSha) || !shaPattern.test(headSha)) {
    throw new Error('Invalid review association environment');
  }

  const mergeBase = await gitMergeBase(targetPath, baseSha, headSha);
  const commits = await gitHeadCommits(targetPath, mergeBase, headSha);
  const associations = await listReviewAssociations({
    commits,
    repository,
    pullNumber,
    token,
    graphql,
  });
  await writeFile(output, `${JSON.stringify(associations, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

if (isMainModule(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
