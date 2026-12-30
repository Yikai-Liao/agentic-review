import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isMainModule, requiredEnv } from './cli.ts';
import { appendReviewAttachments } from './prepare-review-input.ts';
import { downloadVideos, type Attachment, type VideoAttachment } from './pr-image-attachments.ts';

export async function main() {
  const temporary = requiredEnv('RUNNER_TEMP');
  const contextDir = path.join(temporary, 'review-context');
  const staged = JSON.parse(await readFile(path.join(contextDir, 'video-attachments.json'), 'utf8')) as { videos: VideoAttachment[] };
  const attachmentsPath = path.join(contextDir, 'attachments.json');
  const inputPath = path.join(temporary, 'review-input.json');
  const existing = JSON.parse(await readFile(attachmentsPath, 'utf8')) as Attachment[];
  const extracted = await downloadVideos(staged.videos, path.join(contextDir, 'attachments'));
  const attachments = [...existing, ...extracted];
  await chmod(attachmentsPath, 0o600);
  await writeFile(attachmentsPath, `${JSON.stringify(attachments, null, 2)}\n`, { mode: 0o400 });
  await chmod(attachmentsPath, 0o400);
  appendReviewAttachments(inputPath, attachments);
}

if (isMainModule(import.meta.url)) main().catch(error => { console.error(error); process.exitCode = 1; });
