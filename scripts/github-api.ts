import { isRecord } from './review-protocol.ts';

// Canonical GitHub REST and GraphQL HTTP transport for central control scripts.
// Adds versioned GitHub headers, validates HTTP/GraphQL errors with domain labels,
// and implements 100-item page iteration.

export const defaultGithubApi = 'https://api.github.com';
export const defaultGithubGraphql = 'https://api.github.com/graphql';

export function githubHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    ...extra,
  };
}

export async function githubRequest<T>(options: {
  url: string;
  token: string;
  init?: RequestInit;
  fetchImpl?: typeof fetch;
  errorLabel?: string;
}): Promise<T> {
  const hasBody = options.init?.body !== undefined;
  const response = await (options.fetchImpl ?? fetch)(options.url, {
    ...options.init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${options.token}`,
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      'X-GitHub-Api-Version': '2022-11-28',
      ...options.init?.headers,
    },
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(options.errorLabel
      ? `${options.errorLabel}: ${response.status}`
      : `GitHub API ${response.status}: ${body}`);
  }
  return (body ? JSON.parse(body) : undefined) as T;
}

export async function githubPaginate<T>(
  fetchPage: (page: number) => Promise<T[]>,
  pageSize = 100,
): Promise<T[]> {
  const results: T[] = [];
  for (let page = 1; ; page++) {
    const batch = await fetchPage(page);
    results.push(...batch);
    if (batch.length < pageSize) return results;
  }
}

export async function githubGraphqlRepository(options: {
  graphql?: string;
  token: string;
  query: string;
  variables: Record<string, unknown>;
  fetchImpl?: typeof fetch;
  label: string;
}): Promise<Record<string, unknown>> {
  const body = await githubRequest<unknown>({
    url: options.graphql ?? defaultGithubGraphql,
    token: options.token,
    init: {
      method: 'POST',
      body: JSON.stringify({ query: options.query, variables: options.variables }),
    },
    fetchImpl: options.fetchImpl,
    errorLabel: `GitHub GraphQL ${options.label} lookup failed`,
  });
  if (!isRecord(body)
    || (Array.isArray(body.errors) && body.errors.length)
    || !isRecord(body.data)
    || !isRecord(body.data.repository)) {
    throw new Error(`Invalid GitHub GraphQL ${options.label} response`);
  }
  return body.data.repository;
}
