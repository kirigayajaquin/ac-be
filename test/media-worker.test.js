import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cloudMedia } from '../src/media.js';
import { createMediaWorker } from '../worker/index.js';
import { createMediaSigner, mediaPath } from '../worker/media-links.js';
import { cloudUploads, imgBBUrl, verifyImgBB } from '../src/uploads.js';

const env = {
  MEDIA_WORKER_URL: 'https://media.example.test',
  MEDIA_SIGNING_SECRET: 'test-only-signing-key-with-at-least-32-bytes',
  B2_S3_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
  B2_BUCKET: 'airchive-test',
  B2_KEY_ID: 'dummy-key',
  B2_APP_KEY: 'dummy-app-key',
};
const file = 'videos/cerita sore #1.mp4';

test('tautan Express mengotorisasi Worker, yang meneruskan HEAD dan byte range ke B2', async t => {
  const calls = [];
  const worker = createMediaWorker({
    getCache: () => null,
    fetchUpstream: async request => {
      calls.push({ method: request.method, range: request.headers.get('Range') });
      assert.equal(new URL(request.url).origin, env.B2_S3_ENDPOINT);
      assert.equal(request.redirect, 'manual');
      assert.equal(new URL(request.url).pathname, '/airchive-test/videos/cerita%20sore%20%231.mp4');
      assert.match(request.headers.get('Authorization'), /^AWS4-HMAC-SHA256 /);
      const range = request.headers.has('Range');
      return new Response(request.method === 'HEAD' ? null : 'ab', {
        status: range ? 206 : 200,
        headers: { 'Content-Length': range ? '2' : '4', 'Accept-Ranges': 'bytes',
          ...(range ? { 'Content-Range': 'bytes 0-1/4' } : {}) },
      });
    },
  });
  t.mock.method(globalThis, 'fetch', (url, options) => worker.fetch(new Request(url, options), env));
  const media = cloudMedia(env);
  await media.verify(file, 'video');
  const { url } = await media.sign(file, 'video');
  assert.equal(new URL(url).origin, env.MEDIA_WORKER_URL);
  const result = await worker.fetch(new Request(url, { headers: { Range: 'bytes=0-1' } }), env);
  assert.equal(result.status, 206);
  assert.equal(result.headers.get('Content-Range'), 'bytes 0-1/4');
  assert.equal(result.headers.get('Content-Type'), 'video/mp4');
  assert.equal(await result.text(), 'ab');
  assert.deepEqual(calls, [{ method: 'HEAD', range: null }, { method: 'GET', range: 'bytes=0-1' }]);
  assert.throws(() => media.validate('https://unknown.example/video.mp4', 'video'), { status: 400 });
  assert.throws(() => media.validate('video/../cover.jpg', 'image'), { status: 400 });
  assert.throws(() => media.validate('cover.constructor', 'image'), { status: 400 });
});

test('tanda tangan diuji sebelum cache dan respons penuh dapat dipakai oleh tautan baru', async () => {
  const entries = new Map();
  const jobs = [];
  let originRequests = 0;
  const cache = {
    async match(request) {
      assert.equal(new URL(request.url).search, '');
      return entries.get(request.url)?.clone();
    },
    async put(request, response) {
      entries.set(request.url, response);
    },
  };
  const worker = createMediaWorker({
    getCache: () => cache,
    fetchUpstream: async () => {
      originRequests++;
      return new Response('abcd', { headers: { 'Content-Length': '4' } });
    },
  });
  const request = (url, init) => worker.fetch(new Request(url, init), env, { waitUntil: p => jobs.push(p) });
  const media = cloudMedia(env);
  const { url } = await media.sign(file, 'video');
  const first = await request(url);
  assert.equal(first.headers.get('X-Media-Cache'), 'MISS');
  assert.equal(await first.text(), 'abcd');
  await Promise.all(jobs);

  const modified = new URL(url);
  modified.searchParams.delete('sig');
  assert.equal((await request(modified)).status, 403);
  assert.equal((await request(url.replace('cerita', 'konten'))).status, 403);
  const path = mediaPath(file);
  const expires = Math.floor(Date.now() / 1000) - 1;
  const signature = await createMediaSigner(env.MEDIA_SIGNING_SECRET).sign(path, expires);
  assert.equal((await request(env.MEDIA_WORKER_URL + path + '?exp=' + expires + '&sig=' + signature)).status, 403);
  assert.equal((await request(url, { method: 'POST' })).status, 405);

  const later = Math.floor(Date.now() / 1000) + 300;
  const next = await createMediaSigner(env.MEDIA_SIGNING_SECRET).sign(path, later);
  const hit = await request(env.MEDIA_WORKER_URL + path + '?exp=' + later + '&sig=' + next);
  assert.equal(hit.headers.get('X-Media-Cache'), 'HIT');
  assert.equal(hit.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(await hit.text(), 'abcd');
  assert.equal(originRequests, 1);
});

test('GET dari byte nol mengisi cache dalam satu pembacaan B2 untuk seek berikutnya', async () => {
  const originRanges = [];
  const jobs = [];
  let cached;
  const cache = {
    async match(request) {
      if (!cached) return undefined;
      assert.equal(request.url, cached.url);
      assert.equal(request.headers.get('Range'), 'bytes=3-5');
      return new Response(cached.body.slice(3, 6), { status: 206, headers: {
        'Content-Length': '3', 'Content-Range': 'bytes 3-5/8',
      } });
    },
    async put(request, response) {
      assert.equal(request.headers.get('Range'), null);
      assert.equal(new URL(request.url).search, '');
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Content-Length'), '8');
      assert.equal(response.headers.get('Content-Range'), null);
      assert.equal(response.headers.get('Cache-Control'), 'public, max-age=86400');
      cached = { url: request.url, body: await response.text() };
    },
  };
  const worker = createMediaWorker({
    getCache: () => cache,
    fetchUpstream: async request => {
      originRanges.push(request.headers.get('Range'));
      return new Response('abcdefgh', { headers: { 'Content-Length': '8' } });
    },
  });
  const { url } = await cloudMedia(env).sign(file, 'video');
  const request = range => worker.fetch(new Request(url, { headers: { Range: range } }), env, {
    waitUntil: promise => jobs.push(promise),
  });

  const first = await request('bytes=0-');
  assert.equal(first.status, 206);
  assert.equal(first.headers.get('Content-Range'), 'bytes 0-7/8');
  assert.equal(first.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(first.headers.get('X-Media-Cache'), 'MISS');
  assert.equal(await first.text(), 'abcdefgh');
  await Promise.all(jobs);

  const seek = await request('bytes=3-5');
  assert.equal(seek.status, 206);
  assert.equal(seek.headers.get('Content-Range'), 'bytes 3-5/8');
  assert.equal(seek.headers.get('X-Media-Cache'), 'HIT');
  assert.equal(await seek.text(), 'def');
  assert.deepEqual(originRanges, [null]);
});

test('unggahan cloud memberi izin PUT terbatas dan mengirim thumbnail dari server ke ImgBB', async t => {
  const uploads = cloudUploads({ ...env,
    B2_UPLOAD_KEY_ID: 'write-test-key', B2_UPLOAD_APP_KEY: 'write-test-secret', IMGBB_API_KEY: 'imgbb-test-key' });
  await assert.rejects(uploads.prepareVideo({ name: 'uji.mp4', size: 0 }), { status: 400 });
  const { uploadUrl, value } = await uploads.prepareVideo({ name: 'uji.mp4', size: 20 });
  const url = new URL(uploadUrl);
  assert.equal(url.origin, env.B2_S3_ENDPOINT);
  assert.equal(url.pathname, '/' + env.B2_BUCKET + '/' + value);
  assert.match(value, /^videos\/[0-9a-f-]+\.mp4$/);
  assert.equal(url.searchParams.get('X-Amz-Expires'), '900');
  assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'content-length;content-type;host');
  assert.ok(url.searchParams.has('X-Amz-Signature'));
  assert.ok(!uploadUrl.includes('write-test-secret'));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.imgbb.com/1/upload');
    assert.equal(options.method, 'POST');
    assert.equal(options.body.get('key'), 'imgbb-test-key');
    assert.equal(options.body.get('image').type, 'image/jpeg');
    return Response.json({ success: true, data: { url: 'https://i.ibb.co/example/thumb.jpg', delete_url: 'private' } });
  });
  assert.equal(await uploads.image(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg'), 'https://i.ibb.co/example/thumb.jpg');
  assert.equal(imgBBUrl('https://i.ibb.co.evil.test/thumb.jpg'), null);
});

test('thumbnail ImgBB diperiksa melalui URL proxy yang dipakai frontend', async t => {
  const source = 'https://i.ibb.co/example/thumb.jpg';
  let status = 200;
  const http = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const proxy = new URL(url);
    assert.equal(proxy.origin, 'https://wsrv.nl');
    assert.equal(proxy.searchParams.get('url'), source);
    assert.equal(options.method, 'HEAD');
    return new Response(null, { status, headers: { 'Content-Type': 'image/jpeg' } });
  });
  await verifyImgBB(source);
  status = 404;
  await assert.rejects(verifyImgBB(source), { status: 400 });
  await assert.rejects(verifyImgBB('https://example.org/thumb.jpg'), { status: 400 });
  assert.equal(http.mock.callCount(), 2);
});

test('Worker menerima endpoint B2 tanpa skema dan menjelaskan binding yang belum terpasang', async t => {
  const media = cloudMedia(env);
  const { url } = await media.sign(file, 'video');
  const worker = createMediaWorker({
    getCache: () => null,
    fetchUpstream: async request => {
      assert.equal(new URL(request.url).origin, env.B2_S3_ENDPOINT);
      return new Response(null, { status: 200 });
    },
  });
  const hostOnly = { ...env, B2_S3_ENDPOINT: new URL(env.B2_S3_ENDPOINT).hostname };
  assert.equal((await worker.fetch(new Request(url), hostOnly)).status, 200);

  const missing = { ...hostOnly, B2_APP_KEY: '' };
  const badLink = new URL(url);
  badLink.searchParams.set('sig', 'A'.repeat(43));
  assert.equal((await worker.fetch(new Request(badLink), missing)).status, 403);
  const logs = t.mock.method(console, 'error', () => {});
  const broken = await worker.fetch(new Request(url), missing);
  assert.equal(broken.status, 503);
  assert.equal(broken.headers.get('X-Airchive-Media-Error'), 'worker-config');
  assert.deepEqual(logs.mock.calls[0].arguments, ['Airchive Worker: periksa binding B2_APP_KEY']);

  t.mock.method(globalThis, 'fetch', async () => broken);
  await assert.rejects(media.verify(file, 'video'), { message: /Variables and Secrets/ });
});

test('pemeriksaan video mengulang sekali saat Worker gagal membaca B2', async t => {
  const statuses = [502, 200, 502, 502];
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.method, 'HEAD');
    const status = statuses.shift();
    return new Response(null, { status, headers: status === 502 ? { 'X-Airchive-Media-Error': 'b2-origin' } : {} });
  });
  const media = cloudMedia(env);
  await media.verify(file, 'video');
  assert.equal(fetch.mock.callCount(), 2);
  await assert.rejects(media.verify(file, 'video'), { status: 502 });
  assert.equal(fetch.mock.callCount(), 4);
});
