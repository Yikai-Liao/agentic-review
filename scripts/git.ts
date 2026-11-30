import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { shaPattern } from './review-protocol.ts';

// Canonical subprocess runner and safe Git queries.
// Always uses maxBuffer: Infinity so large diffs/histories never truncate or crash,
// and disables external diff drivers/textconv when reading target repositories.

const exec = promisify(execFile);

export type CommandRunner = (command: string, args: string[]) => Promise<string>;

export const runCommand: CommandRunner = async (command, args) =>
  (await exec(command, args, { encoding: 'utf8', maxBuffer: Infinity })).stdout;

export const safeDiffOptions = ['--no-ext-diff', '--no-textconv'] as const;

export function gitExec(target: string, args: string[], run: CommandRunner = runCommand): Promise<string> {
  return run('git', ['-C', target, ...args]);
}

export async function gitMergeBase(
  target: string,
  baseSha: string,
  headSha: string,
  run: CommandRunner = runCommand,
): Promise<string> {
  const mergeBase = (await gitExec(target, ['merge-base', baseSha, headSha], run)).trim();
  if (!shaPattern.test(mergeBase)) throw new Error('Invalid merge base');
  return mergeBase;
}

export async function gitHeadCommits(
  target: string,
  mergeBase: string,
  headSha: string,
  run: CommandRunner = runCommand,
): Promise<string[]> {
  const stdout = (await gitExec(target, ['rev-list', '--topo-order', headSha, `^${mergeBase}`], run)).trim();
  return stdout ? stdout.split('\n') : [];
}

export async function gitChangedFiles(
  target: string,
  range: string,
  run: CommandRunner = runCommand,
): Promise<string[]> {
  const stdout = await gitExec(
    target,
    ['--no-pager', '--literal-pathspecs', 'diff', ...safeDiffOptions, '--no-renames', '--name-only', '-z', range, '--'],
    run,
  );
  return stdout.split('\0').filter(Boolean);
}
