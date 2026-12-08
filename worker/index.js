import { createB2Client } from './b2-client.js';
import { contentType, createMediaSigner, mediaKey, mediaPath } from './media-links.js';

const mediaHeaders = ['accept-ranges', 'content-length', 'content-range', 'content-encoding', 'etag', 'last-modified'];
const baseHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range, Content-Length, ETag',
  'X-Content-Type-Options': 'nosniff',
};

function errorResponse(status, text, headers = {}) {
  return new Response(text, { status, headers: { ...baseHeaders, ...headers, 'Cache-Control': 'no-store' } });
}

function configurationError(bindings) {
  console.error('Airchive Worker: periksa binding ' + bindings.join(', '));
  return errorResponse(503, 'Konfigurasi Worker Cloudflare belum lengkap.', { 'X-Airchive-Media-Error': 'worker-config' });
}

function responseHeaders(upstream, type, expires) {
  const headers = new Headers(baseHeaders);
  for (const name of mediaHeaders) {
    const value = upstream.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set('Content-Type', type);
  headers.set('Cache-Control', type.startsWith('video/') ? 'private, no-store'
    : 'private, max-age=' + Math.max(0, Math.min(86400, expires - Math.floor(Date.now() / 1000))));
  return headers;
}

export function createMediaWorker({
  fetchUpstream = request => fetch(request),
  getCache = () => globalThis.caches?.default,
} = {}) {
  let configuration;
  return {
    async fetch(request, env, context) {
      const url = new URL(request.url);
      let type;
      try {
        const key = mediaKey(url.pathname);
        if (mediaPath(key) !== url.pathname || !(type = contentType(key))) return errorResponse(404, 'Media tidak ditemukan.');
      } catch {
        return errorResponse(404, 'Media tidak ditemukan.');
      }

      const method = request.method;
      if (method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...baseHeaders,
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS', 'Access-Control-Allow-Headers': 'Range, If-Range',
        'Access-Control-Max-Age': '86400',
      } });
      if (method !== 'GET' && method !== 'HEAD') {
        return errorResponse(405, 'Metode tidak diizinkan.', { Allow: 'GET, HEAD, OPTIONS' });
      }

      const expires = Number(url.searchParams.get('exp'));
      const signature = url.searchParams.get('sig') || '';
      if (!Number.isSafeInteger(expires) || expires <= Math.floor(Date.now() / 1000)) {
        return errorResponse(403, 'Tautan media tidak berlaku.');
      }

      try {
        if (configuration?.env !== env) {
          try {
            configuration = { env, signer: createMediaSigner(env.MEDIA_SIGNING_SECRET) };
          } catch {
            return configurationError(['MEDIA_SIGNING_SECRET']);
          }
        }
        if (!await configuration.signer.verify(url.pathname, expires, signature)) {
          return errorResponse(403, 'Tautan media tidak berlaku.');
        }
        if (!configuration.b2) {
          const missing = ['B2_S3_ENDPOINT', 'B2_BUCKET', 'B2_KEY_ID', 'B2_APP_KEY']
            .filter(name => typeof env[name] !== 'string' || !env[name].trim());
          if (missing.length) return configurationError(missing);
          try {
            configuration.b2 = createB2Client({
              endpoint: env.B2_S3_ENDPOINT, bucket: env.B2_BUCKET, keyId: env.B2_KEY_ID, appKey: env.B2_APP_KEY,
            });
          } catch {
            return configurationError(['B2_S3_ENDPOINT', 'B2_BUCKET']);
          }
        }
        const { endpoint, client } = configuration.b2;

        const range = request.headers.get('Range');
        const ifRange = request.headers.get('If-Range');
        if (range && !/^bytes=(?:[0-9]+-[0-9]*|-[0-9]+)$/i.test(range)) return errorResponse(416, 'Rentang tidak didukung.');
        const cache = method === 'GET' && !ifRange ? getCache() : null;
        const cacheKey = cache && new Request(new URL(url.pathname, url.origin));
        const lookup = cacheKey && range ? new Request(cacheKey, { headers: { Range: range } }) : cacheKey;
        const hit = cache && await cache.match(lookup).catch(() => null);
        if (hit && (!range || hit.status === 206 || hit.status === 416)) {
          const headers = responseHeaders(hit, type, expires);
          headers.set('X-Media-Cache', 'HIT');
          return new Response(hit.body, { status: hit.status, headers });
        }
        if (hit?.body) await hit.body.cancel();

        // This range already asks for every byte, so one read can also fill the cache.
        const rangeRequestsFullVideo = cache && type.startsWith('video/') && /^bytes=0-$/i.test(range ?? '');
        const headers = new Headers();
        if (range && !rangeRequestsFullVideo) headers.set('Range', range);
        if (ifRange) headers.set('If-Range', ifRange);
        const originPath = url.pathname.slice('/media'.length);
        const upstreamRequest = await client.sign(endpoint + originPath, { method, headers, redirect: 'manual' });
        const upstream = await fetchUpstream(upstreamRequest);
        if (![200, 206, 416].includes(upstream.status)) {
          if (upstream.body) await upstream.body.cancel();
          const status = upstream.status === 404 ? 404 : 502;
          return status === 404 ? errorResponse(404, 'Media tidak ditemukan.')
            : errorResponse(502, 'Media gagal dimuat dari Backblaze B2.', { 'X-Airchive-Media-Error': 'b2-origin' });
        }

        const forwarded = responseHeaders(upstream, type, expires);
        forwarded.set('X-Media-Cache', 'MISS');
        const response = new Response(method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers: forwarded });
        const size = Number(forwarded.get('Content-Length'));
        const fullWithLength = upstream.status === 200 && Number.isSafeInteger(size) && size > 0;
        if (cache && (!range || rangeRequestsFullVideo) && fullWithLength && size <= 24 * 1024 * 1024) {
          const copy = response.clone();
          copy.headers.set('Cache-Control', 'public, max-age=86400');
          context.waitUntil(cache.put(cacheKey, copy).catch(() => {}));
        }
        if (rangeRequestsFullVideo && fullWithLength) {
          forwarded.set('Content-Range', 'bytes 0-' + (size - 1) + '/' + size);
          forwarded.set('Accept-Ranges', 'bytes');
          return new Response(response.body, { status: 206, headers: forwarded });
        }
        return response;
      } catch {
        return errorResponse(502, 'Layanan media gagal memuat berkas.');
      }
    },
  };
}

export default createMediaWorker();
