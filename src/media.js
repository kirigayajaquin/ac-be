import { setTimeout as delay } from 'node:timers/promises';
import { contentType, createMediaSigner, mediaKey, mediaPath } from '../worker/media-links.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function cloudMedia(env = process.env) {
  const worker = URL.parse(env.MEDIA_WORKER_URL || '');
  const local = worker?.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(worker.hostname);
  if (!worker || (worker.protocol !== 'https:' && !local) || worker.href !== worker.origin + '/') {
    throw new Error('MEDIA_WORKER_URL harus berupa alamat asal Cloudflare Worker.');
  }
  const signer = createMediaSigner(env.MEDIA_SIGNING_SECRET);

  function objectPath(value, kind) {
    let path;
    let key;
    try {
      if (typeof value !== 'string' || !value) throw new Error();
      const url = URL.parse(value);
      if (url && (url.origin !== worker.origin || url.search || url.hash || url.username || url.password)) {
        throw new Error();
      }
      key = url ? mediaKey(url.pathname) : value;
      path = mediaPath(key);
    } catch {
      throw new HttpError(400, 'Enter a B2 file path or a media URL from the Airchive Worker.');
    }
    const type = contentType(key);
    if (!type?.startsWith(kind + '/')) {
      throw new HttpError(400, kind === 'video' ? 'Use an MP4 video.' : 'Use a WebP, JPEG, PNG, or AVIF image.');
    }
    return path;
  }

  async function signedLink(path, ttl, start = Math.floor(Date.now() / 1000)) {
    const expires = start + ttl;
    const url = new URL(path, worker.origin);
    url.searchParams.set('exp', String(expires));
    url.searchParams.set('sig', await signer.sign(path, expires));
    return { url: url.href, expiresAt: new Date(expires * 1000).toISOString() };
  }

  return {
    validate: objectPath,
    async verify(value, kind) {
      const { url } = await signedLink(objectPath(value, kind), 60);
      const check = () => fetch(url, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(8000) });
      let response;
      try {
        response = await check();
        if (response.status === 502 && response.headers.get('X-Airchive-Media-Error') === 'b2-origin') {
          await delay(400);
          response = await check();
        }
      } catch {
        throw new HttpError(502, 'Can’t reach the Cloudflare Worker. Check the Worker URL and try again.');
      }
      if (response.status === 404) throw new HttpError(400, 'The media file was not found in Backblaze B2.');
      if (response.status === 403) {
        throw new HttpError(502, 'The Cloudflare Worker rejected the signed URL. Check that MEDIA_SIGNING_SECRET matches in Express and the Worker.');
      }
      const reason = response.headers.get('X-Airchive-Media-Error');
      if (reason === 'worker-config') {
        throw new HttpError(502, 'The Cloudflare Worker is missing required settings. Check Variables and Secrets on the active Worker.');
      }
      if (reason === 'b2-origin') {
        throw new HttpError(502, 'The Cloudflare Worker couldn’t read the B2 bucket. Check the bucket and its B2 read key.');
      }
      if (!response.ok) throw new HttpError(502, `The Cloudflare Worker couldn’t verify the file (HTTP ${response.status}). Check the Worker deployment and logs.`);
    },
    async sign(value, kind) {
      const path = objectPath(value, kind);
      if (kind === 'video') return signedLink(path, 30 * 60);
      const day = 86400;
      return signedLink(path, 2 * day, Math.floor(Date.now() / (day * 1000)) * day);
    },
  };
}
