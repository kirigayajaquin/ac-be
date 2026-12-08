import { randomUUID } from 'node:crypto';
import { createB2Client } from '../worker/b2-client.js';
import { HttpError } from './media.js';

export const videoLimit = 100 * 1024 * 1024;
export const imageLimit = 8 * 1024 * 1024;

const formats = new Map([
  ['image/jpeg', { extension: 'jpg', matches: bytes => bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) }],
  ['image/png', { extension: 'png', matches: bytes => bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) }],
  ['image/webp', { extension: 'webp', matches: bytes => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' }],
]);

export function validateImage(bytes, type) {
  const format = formats.get(type);
  if (!format || !Buffer.isBuffer(bytes) || !format.matches(bytes)) {
    throw new HttpError(400, 'Choose a valid JPEG, PNG, or WebP image.');
  }
  return format.extension;
}

export function validateVideoSize(size) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > videoLimit) {
    throw new HttpError(400, 'Choose an MP4 file up to 100 MiB.');
  }
}

export function imgBBUrl(value) {
  if (!value || typeof value !== 'string') return null;
  const url = URL.parse(value);
  if (!url || url.origin !== 'https://i.ibb.co' || url.username || url.password || url.search || url.hash
    || url.pathname === '/') return null;
  return url.href;
}

export async function verifyImgBB(url) {
  const source = imgBBUrl(url);
  if (!source) throw new HttpError(400, 'Enter a valid ImgBB image URL.');
  const proxy = 'https://wsrv.nl/?url=' + encodeURIComponent(source);
  let response;
  try {
    response = await fetch(proxy, { method: 'HEAD', signal: AbortSignal.timeout(8000), redirect: 'error' });
  } catch {
    throw new HttpError(502, 'The image proxy couldn’t verify the ImgBB thumbnail. Try again.');
  }
  if (response.status === 404 || response.status === 410) throw new HttpError(400, 'The thumbnail was not found on ImgBB.');
  if (!response.ok || !response.headers.get('Content-Type')?.startsWith('image/')) {
    throw new HttpError(502, 'The image proxy couldn’t verify the ImgBB thumbnail. Try again.');
  }
}

export function cloudUploads(env = process.env) {
  let b2;
  return {
    async prepareVideo({ size, name }) {
      validateVideoSize(size);
      if (typeof name !== 'string' || !/\.mp4$/i.test(name)) throw new HttpError(400, 'Choose an MP4 file.');
      try {
        b2 ??= createB2Client({
          endpoint: env.B2_S3_ENDPOINT, bucket: env.B2_BUCKET,
          keyId: env.B2_UPLOAD_KEY_ID, appKey: env.B2_UPLOAD_APP_KEY,
        });
      } catch {
        throw new HttpError(503, 'Backblaze B2 uploads are not configured.');
      }
      const value = 'videos/' + randomUUID() + '.mp4';
      const target = new URL(b2.endpoint + '/' + value);
      target.searchParams.set('X-Amz-Expires', '900');
      const request = await b2.client.sign(target.href, {
        method: 'PUT',
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(size) },
        aws: { signQuery: true, allHeaders: true },
      });
      return { uploadUrl: request.url, value };
    },
    async image(bytes, type) {
      const extension = validateImage(bytes, type);
      if (!env.IMGBB_API_KEY) throw new HttpError(503, 'ImgBB uploads are not configured.');
      const data = new FormData();
      data.append('key', env.IMGBB_API_KEY);
      data.append('image', new Blob([bytes], { type }), randomUUID() + '.' + extension);
      let response;
      let result;
      try {
        response = await fetch('https://api.imgbb.com/1/upload', {
          method: 'POST', body: data, signal: AbortSignal.timeout(25000), redirect: 'error',
        });
        result = await response.json();
      } catch {
        throw new HttpError(502, 'ImgBB couldn’t upload the image. Try again.');
      }
      const url = imgBBUrl(result?.data?.url);
      if (!response.ok || !result?.success || !url) throw new HttpError(502, 'ImgBB couldn’t upload the image. Try again.');
      return url;
    },
  };
}
