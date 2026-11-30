import { runCommand, type CommandRunner } from './git.ts';
import { readDiscussion } from './refresh-review-discussion.ts';
import { isMainModule } from './review-protocol.ts';

// gh pr view --comments omits inline comments and replies; reuse the current PR's full paginated reading.
export async function main(
  repository = process.argv[2],
  pull = process.argv[3],
  run: CommandRunner = runCommand,
) {
  if (!repository || !pull) throw new Error('Usage: read-related-pr.ts <owner/repo> <pull-number>');
  const { discussion } = await readDiscussion(repository, pull, run);
  const metadata = JSON.parse(await run('gh', ['pr', 'view', pull, '--repo', repository,
    '--json', 'number,title,url,body,state,baseRefName,headRefName,baseRefOid,headRefOid']));
  return JSON.stringify({ repository, number: Number(pull), metadata, ...discussion }, null, 2);
}

if (isMainModule(import.meta.url)) {
  main().then(console.log).catch(error => { console.error(error); process.exitCode = 1; });
}
