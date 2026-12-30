import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { downloadAttachments, downloadVideos, extractImages, extractVideos, MAX_IMAGE_BYTES, MAX_TOTAL_BYTES, unavailableMetadata } from '../scripts/pr-image-attachments.ts';

const host = 'https://user-images.githubusercontent.com';
const png = Buffer.from([137,80,78,71,13,10,26,10,1]);
const item = (url: string, source = 'pr_body') => ({ url, source, alt: 'diagram' });
const response = (bytes: Buffer, type = 'image/png', status = 200) => new Response(new Uint8Array(bytes),{status,headers:{'content-type':type}});
test('extracts video URLs from video src and links, then enforces host, credential and count guards', async () => {
  const videos=extractVideos('<video src="https://user-images.githubusercontent.com/a.mp4"></video><a href="https://user-images.githubusercontent.com/b.webm?x=1">x</a><a href="https://evil.test/c.mov">x</a>','pr_body');
  assert.equal(videos.length,3);
  const dir=await mkdtemp(path.join(process.cwd(),'.attachment-test-')); try {
    const payload=Buffer.from([0,0,0,24,...Buffer.from('ftyp'),0,0,0,0]); let requests=0;
    const out=await downloadVideos(videos,dir,async()=>{requests++;return response(payload,'video/mp4');}, async()=>{});
    assert.equal(requests,2); assert.equal(out.length,3); assert.equal(out[2].status,'unavailable'); assert.match(out[2].reason!,/count cap/);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('extracts a video contact sheet through the ffmpeg runner and removes the temporary video', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), '.attachment-test-')); try {
    const payload = Buffer.from([0, 0, 0, 24, ...Buffer.from('ftyp'), 0, 0, 0, 0]);
    let input = '', output = '';
    const out = await downloadVideos([item(`${host}/preview.mp4`)], dir, async () => response(payload, 'video/mp4'), async (source, sheet) => { input = source; output = sheet; });
    assert.equal(out[0].path, output); assert.equal(out[0].type, 'video_contact_sheet'); assert.match(output, /video-01-sheet\.png$/); assert.match(input, /\.video-1\.mp4$/);
    assert.equal((await readdir(dir)).some(file => file.startsWith('.video-')), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('missing or failing ffmpeg produces an unavailable attachment without failing preparation', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), '.attachment-test-')); try {
    const payload = Buffer.from([0, 0, 0, 24, ...Buffer.from('ftyp'), 0, 0, 0, 0]);
    const out = await downloadVideos([item(`${host}/preview.mov`)], dir, async () => response(payload, 'video/mp4'), async () => { throw Error('ffmpeg unavailable'); });
    assert.equal(out[0].type, 'unavailable'); assert.equal(out[0].status, 'unavailable'); assert.match(out[0].reason!, /ffmpeg unavailable/);
    assert.equal((await readdir(dir)).some(file => file.startsWith('.video-')), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test('extracts images from PR body and comments with alt text and deduplicates URLs', async () => {
  const items=[...extractImages('<img src="https://user-images.githubusercontent.com/a&amp;b" alt="one">','pr_body'),...extractImages('<img alt="two" src="https://user-images.githubusercontent.com/a&amp;b">','pr_comment:42')];
  assert.deepEqual(items.map(x=>[x.url,x.source,x.alt]),[['https://user-images.githubusercontent.com/a&b','pr_body','one'],['https://user-images.githubusercontent.com/a&b','pr_comment:42','two']]);
  const dir=await mkdtemp(path.join(process.cwd(),'.attachment-test-')); try { let calls=0; const out=await downloadAttachments(items,dir,async()=>{calls++;return response(png);}); assert.equal(calls,1); assert.equal(out.length,1); } finally { await rm(dir,{recursive:true,force:true}); }
});
test('rejects non-allowlisted hosts, redirects, and never forwards credentials', async () => {
  const dir=await mkdtemp(path.join(process.cwd(),'.attachment-test-')); try {
    let options: RequestInit|undefined; const out=await downloadAttachments([item('https://127.0.0.1/x'),item(`${host}/x?token=secret`)],dir,async(_u,o)=>{options=o;return new Response(null,{status:302,headers:{location:'http://127.0.0.1/'}});});
    assert.equal(out.length,2); assert.match(out[0].reason!,/allowlisted/); assert.match(out[1].reason!,/redirect/);
    assert.equal(options?.headers && 'Authorization' in (options.headers as object),false); assert.equal(options?.headers && 'GH_TOKEN' in (options.headers as object),false);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
test('validates MIME and magic bytes and redacts signed query strings', async () => {
  const dir=await mkdtemp(path.join(process.cwd(),'.attachment-test-')); try {
    const out=await downloadAttachments([item(`${host}/x?X-Amz-Credential=secret&token=jwt`),item(`${host}/y`)],dir,async u=>String(u).includes('/x?')?response(png,'text/html'):response(Buffer.from('<svg/>'),'image/png'));
    assert.equal(out.length,2); assert.match(out[0].reason!,/content type/); assert.match(out[1].reason!,/signature/);
    assert.ok(out.every(x=>!JSON.stringify(x).includes('secret')&&!JSON.stringify(x).includes('jwt')));
  } finally { await rm(dir,{recursive:true,force:true}); }
});
test('enforces image count, per-image and aggregate byte caps with partial failure records', async () => {
  const dir=await mkdtemp(path.join(process.cwd(),'.attachment-test-')); try {
    const twelve=Array.from({length:13},(_,i)=>item(`${host}/${i}`));
    const many=await downloadAttachments(twelve,dir,async()=>response(png)); assert.equal(many.filter(x=>x.path).length,12); assert.equal(many.at(-1)?.status,'unavailable');
    const large=Buffer.concat([png,Buffer.alloc(MAX_IMAGE_BYTES)]); const capped=await downloadAttachments([item(`${host}/large`)],dir,async()=>response(large)); assert.match(capped[0].reason!,/size cap/);
    assert.equal(MAX_TOTAL_BYTES,32*1024*1024); assert.equal(MAX_IMAGE_BYTES,8*1024*1024);
    assert.equal(unavailableMetadata('request failed').status,'unavailable');
  } finally { await rm(dir,{recursive:true,force:true}); }
});
