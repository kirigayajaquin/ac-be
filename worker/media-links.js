const prefix = '/media/';
const contentTypes = {
  mp4: 'video/mp4', webp: 'image/webp', jpeg: 'image/jpeg', jpg: 'image/jpeg',
  png: 'image/png', avif: 'image/avif',
};

export function contentType(key) {
  const ext = /\.([a-z0-9]+)$/i.exec(key)?.[1].toLowerCase();
  return Object.hasOwn(contentTypes, ext) ? contentTypes[ext] : null;
}

export function mediaPath(key) {
  const parts = key.split('/');
  if (key.length > 1024 || parts.some(part => !part || part === '.' || part === '..'
    || /[\\\\\u0000-\u001f\u007f]/.test(part))) throw new Error('Path media tidak valid.');
  return prefix + parts.map(encodeURIComponent).join('/');
}

export function mediaKey(path) {
  if (!path.startsWith(prefix)) throw new Error('Path media tidak valid.');
  return path.slice(prefix.length).split('/').map(part => {
    const decoded = decodeURIComponent(part);
    if (decoded.includes('/')) throw new Error('Path media tidak valid.');
    return decoded;
  }).join('/');
}

function toBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function createMediaSigner(secret) {
  const encoder = new TextEncoder();
  if (typeof secret !== 'string' || encoder.encode(secret).length < 32) {
    throw new Error('MEDIA_SIGNING_SECRET minimal 32 byte.');
  }

  const key = crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const message = (path, expires) => encoder.encode(path + '\n' + expires);

  return {
    async sign(path, expires) {
      const signature = await crypto.subtle.sign('HMAC', await key, message(path, expires));
      return toBase64Url(new Uint8Array(signature));
    },
    async verify(path, expires, signature) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(signature)) return false;
      const decoded = atob(signature.replaceAll('-', '+').replaceAll('_', '/') + '=');
      const bytes = Uint8Array.from(decoded, character => character.charCodeAt(0));
      if (toBase64Url(bytes) !== signature) return false;
      return crypto.subtle.verify('HMAC', await key, bytes, message(path, expires));
    },
  };
}
