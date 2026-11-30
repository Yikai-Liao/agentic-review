import { isRecord } from './review-protocol.ts';

export const defaultGithubApi = 'https://api.github.com';

export const githubHeaders = (token: string, hasBody = false): Record<string, string> => ({
  Accept: 'application/vnd.github+json',
  Authorization: `Bearer ${token}`,
  ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
  'X-GitHub-Api-Version': '2022-11-28',
});

export async function githubRequest<T>(options: {
  url: string; token: string; init?: RequestInit; fetchImpl?: typeof fetch; errorLabel?: string;
}): Promise<T> {
  const response = await (options.fetchImpl ?? fetch)(options.url, {
    ...options.init,
    headers: { ...githubHeaders(options.token, options.init?.body !== undefined), ...options.init?.headers },
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(options.errorLabel ? `${options.errorLabel}: ${response.status}` : `GitHub API ${response.status}: ${body}`);
  }
  return (body ? JSON.parse(body) : undefined) as T;
}

export async function githubPaginate<T>(fetchPage: (page: number) => Promise<T[]>, pageSize = 100): Promise<T[]> {
  const results: T[] = [];
  for (let page = 1; ; page++) {
    const batch = await fetchPage(page);
    results.push(...batch);
    if (batch.length < pageSize) return results;
  }
}

export async function githubGraphqlRepository(options: {
  graphql?: string; token: string; query: string; variables: Record<string, unknown>; fetchImpl?: typeof fetch; label: string;
}): Promise<Record<string, unknown>> {
  const body = await githubRequest<unknown>({
    url: options.graphql ?? 'https://api.github.com/graphql',
    token: options.token,
    init: { method: 'POST', body: JSON.stringify({ query: options.query, variables: options.variables }) },
    fetchImpl: options.fetchImpl,
    errorLabel: `GitHub GraphQL ${options.label} lookup failed`,
  });
  if (!isRecord(body) || (Array.isArray(body.errors) && body.errors.length)
    || !isRecord(body.data) || !isRecord(body.data.repository)) {
    throw new Error(`Invalid GitHub GraphQL ${options.label} response`);
  }
  return body.data.repository;
}
