import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

export const MAX_IMAGES = 12, MAX_IMAGE_BYTES = 8 * 1024 * 1024, MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export const MAX_VIDEOS = 2, MAX_VIDEO_BYTES = 30 * 1024 * 1024;
const mimeExt: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const allowedHosts = new Set(['private-user-images.githubusercontent.com', 'user-images.githubusercontent.com', 'raw.githubusercontent.com', 'camo.githubusercontent.com', 'objects.githubusercontent.com']);
const magic: Record<string, (b: Buffer) => boolean> = {
  'image/png': b => b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  'image/jpeg': b => b[0] === 255 && b[1] === 216 && b[2] === 255,
  'image/webp': b => b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
  'image/gif': b => ['GIF87a', 'GIF89a'].includes(b.toString('ascii', 0, 6)),
};
export type Attachment = { path?: string; type?: 'video_contact_sheet' | 'unavailable'; source: string; alt: string; bytes?: number; sha256_prefix?: string; url_redacted?: string; status?: 'unavailable'; reason?: string };
export type VideoAttachment = { url: string; source: string; alt: string };

export function extractImages(html: string, source: string) {
  const results: Array<{ url: string; source: string; alt: string }> = [];
  for (const m of html.matchAll(/<img\b([^>]*)>/gi)) { const attrs = m[1], src = /\bsrc\s*=\s*(["'])(.*?)\1/i.exec(attrs)?.[2]; if (src) results.push({ url: src.replace(/&amp;/g, '&'), source, alt: /\balt\s*=\s*(["'])(.*?)\1/i.exec(attrs)?.[2] ?? '' }); }
  return results;
}
export function extractVideos(html: string, source: string): VideoAttachment[] {
  const results: VideoAttachment[] = [];
  const add = (raw: string | undefined) => { if (raw && /\.(?:mp4|webm|mov)(?:[?#]|$)/i.test(raw)) results.push({ url: raw.replace(/&amp;/g, '&'), source, alt: '' }); };
  for (const m of html.matchAll(/<video\b([^>]*)>/gi)) add(/\bsrc\s*=\s*(["'])(.*?)\1/i.exec(m[1])?.[2]);
  for (const m of html.matchAll(/<a\b([^>]*)>/gi)) add(/\bhref\s*=\s*(["'])(.*?)\1/i.exec(m[1])?.[2]);
  return results;
}
function trustedUrl(raw: string): URL | false {
  let url: URL; try { url = new URL(raw); } catch { return false; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.port || !allowedHosts.has(host) && !/^github-production-user-asset-[a-z0-9-]+\.s3\.amazonaws\.com$/.test(host)) return false;
  return url;
}
export function trustedImageUrl(raw: string) { return Boolean(trustedUrl(raw)); }
// Query strings and credentials are deliberately removed before a video URL crosses the preparation boundary.
export function trustedVideoUrl(raw: string): string | false {
  const url = trustedUrl(raw); if (!url) return false;
  return `${url.origin}${url.pathname}`;
}
export const redactUrl = (raw: string) => { try { const u = new URL(raw); return `${u.origin}${u.pathname}`; } catch { return '[invalid URL]'; } };

export async function stageVideoAttachments(items: VideoAttachment[], file: string): Promise<VideoAttachment[]> {
  const staged: VideoAttachment[] = [], seen = new Set<string>();
  for (const item of items) {
    const url = trustedVideoUrl(item.url); if (!url || seen.has(url)) continue;
    seen.add(url); if (staged.length >= MAX_VIDEOS) break;
    staged.push({ url, source: item.source, alt: item.alt });
  }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${JSON.stringify({ videos: staged }, null, 2)}\n`, { mode: 0o600 });
  return staged;
}

type FfmpegRunner = (input: string, output: string) => Promise<void>;
const runFfmpeg: FfmpegRunner = async (input, output) => {
  await promisify(execFile)('ffmpeg', ['-nostdin', '-v', 'error', '-i', input, '-vf', 'fps=1/1,scale=320:180,tile=4x4', '-frames:v', '1', '-y', output], { timeout: 15000 });
};
export async function downloadVideos(items: VideoAttachment[], dir: string, fetchImpl: typeof fetch = fetch, ffmpeg: FfmpegRunner = runFfmpeg): Promise<Attachment[]> {
  const out: Attachment[] = [], seen = new Set<string>(); await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const item of items) {
    if (seen.has(item.url)) continue;
    if (out.length >= MAX_VIDEOS) { out.push({ type: 'unavailable', source: item.source, alt: item.alt, status: 'unavailable', reason: 'video count cap' }); continue; }
    const safeUrl = trustedVideoUrl(item.url); if (!safeUrl) { out.push({ type: 'unavailable', source: item.source, alt: item.alt, status: 'unavailable', reason: 'host not allowlisted' }); continue; } if (seen.has(safeUrl)) continue; seen.add(safeUrl);
    let temporary: string | undefined;
    try {
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000); let bytes: Buffer;
      try {
        const response = await fetchImpl(safeUrl, { redirect: 'manual', signal: controller.signal });
        if (!response.ok || response.status >= 300 && response.status < 400) throw Error('video request rejected');
        if (!response.body) throw Error('empty response');
        const chunks: Buffer[] = []; let n = 0;
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) { n += chunk.byteLength; if (n > MAX_VIDEO_BYTES) throw Error('video size cap'); chunks.push(Buffer.from(chunk)); }
        bytes = Buffer.concat(chunks, n);
      } finally { clearTimeout(timer); }
      const type = bytes.toString('ascii', 0, 4) === '\x1aE\xdf\xa3' ? 'webm' : bytes.toString('ascii', 4, 8) === 'ftyp' ? 'mp4' : null;
      if (!type) throw Error('video signature mismatch');
      temporary = path.join(dir, `.video-${out.length + 1}.${type}`);
      await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' });
      const sheet = path.join(dir, `video-${String(out.length + 1).padStart(2, '0')}-sheet.png`);
      await ffmpeg(temporary, sheet);
      out.push({ path: sheet, type: 'video_contact_sheet', source: item.source, alt: item.alt });
    } catch (error) {
      out.push({ type: 'unavailable', source: item.source, alt: item.alt, status: 'unavailable', reason: error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, '[URL]') : 'video unavailable' });
    } finally { if (temporary) await rm(temporary, { force: true }); }
  }
  return out;
}

export async function downloadAttachments(items: ReturnType<typeof extractImages>, dir: string, fetchImpl: typeof fetch = fetch): Promise<Attachment[]> {
  const seen = new Set<string>(); let total = 0; const out: Attachment[] = []; await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const item of items) {
    if (seen.has(item.url)) continue; seen.add(item.url); const redacted = redactUrl(item.url);
    if (out.length >= MAX_IMAGES) { out.push({ source: item.source, alt: item.alt, url_redacted: redacted, status: 'unavailable', reason: 'image count cap' }); continue; }
    try {
      if (!trustedImageUrl(item.url)) throw Error('host not allowlisted');
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 10000); let response: Response;
      try {
        response = await fetchImpl(item.url, { redirect: 'manual', signal: controller.signal, headers: { Accept: 'image/png,image/jpeg,image/webp,image/gif' } });
        if (response.status >= 300 && response.status < 400) throw Error('redirect rejected'); if (!response.ok) throw Error(`HTTP ${response.status}`);
        const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase(); if (!magic[type]) throw Error('unsupported content type');
        const limit = Math.min(MAX_IMAGE_BYTES, MAX_TOTAL_BYTES - total); const chunks: Buffer[] = []; let length = 0; if (!response.body) throw Error('empty response');
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) { length += chunk.byteLength; if (length > limit) throw Error('size cap'); chunks.push(Buffer.from(chunk)); }
        const bytes = Buffer.concat(chunks, length); if (!magic[type](bytes)) throw Error('image signature mismatch'); total += bytes.length;
        const file = path.join(dir, `img-${String(out.filter(x => x.path).length + 1).padStart(2, '0')}.${mimeExt[type]}`);
        await writeFile(file, bytes, { mode: 0o400, flag: 'wx' }); out.push({ path: file, source: item.source, alt: item.alt, bytes: bytes.length, sha256_prefix: createHash('sha256').update(bytes).digest('hex').slice(0, 12) });
      } finally { clearTimeout(timer); }
    } catch (error) { out.push({ source: item.source, alt: item.alt, url_redacted: redacted, status: 'unavailable', reason: error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, '[URL]') : 'download failed' }); }
  }
  return out;
}
export function unavailableMetadata(reason: string): Attachment { return { source: 'pr_body', alt: '', url_redacted: '[metadata unavailable]', status: 'unavailable', reason }; }
export function ffmpegOnPath() { return new Promise<boolean>(resolve => execFile('sh', ['-c', 'command -v ffmpeg >/dev/null 2>&1'], error => resolve(!error))); }
export type { FfmpegRunner };
