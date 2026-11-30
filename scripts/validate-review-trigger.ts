import { defaultGithubApi, githubRequest } from './github-api.ts';

type Comment = { id: number; body: string; in_reply_to_id?: number | null; issue_url?: string; pull_request_url?: string };

export async function validateReviewTrigger(options: {
  repository: string;
  pullNumber: string;
  source: string;
  commentId: string;
  commentRootId: string;
  body: string;
  token: string;
  api?: string;
  fetchImpl?: typeof fetch;
}) {
  if (!/^(thread|pr_comment)$/.test(options.source) || !/^\d+$/.test(options.commentId) || !/^\d+$/.test(options.commentRootId)) {
    throw new Error('Invalid review trigger metadata');
  }
  const api = options.api ?? defaultGithubApi;
  const route = options.source === 'thread'
    ? `/repos/${options.repository}/pulls/comments/${options.commentId}`
    : `/repos/${options.repository}/issues/comments/${options.commentId}`;
  const comment = await githubRequest<Comment>({
    url: `${api}${route}`,
    token: options.token,
    fetchImpl: options.fetchImpl,
    errorLabel: 'Review trigger lookup failed',
  });
  const expectedIssue = `/repos/${options.repository}/issues/${options.pullNumber}`;
  if (options.source === 'thread') {
    if (comment.pull_request_url !== `${api}/repos/${options.repository}/pulls/${options.pullNumber}`) {
      throw new Error('Review thread is not on the requested pull request');
    }
    if (String(comment.in_reply_to_id ?? comment.id) !== options.commentRootId) {
      throw new Error('Review thread root does not match request');
    }
  } else if (comment.issue_url !== `${api}${expectedIssue}` || String(comment.id) !== options.commentRootId) {
    throw new Error('Review comment is not on the requested pull request');
  }
}
