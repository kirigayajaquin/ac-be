import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { initialize } from './db.js';
import { HttpError } from './media.js';

export const demoAssets = fileURLToPath(new URL('../demo/', import.meta.url));
export const demoUploads = fileURLToPath(new URL('../demo-data/uploads/', import.meta.url));
export const demoUploadUrl = '/api/demo-media/';

export async function saveDemoUpload(bytes, extension, directory = demoUploads) {
  await mkdir(directory, { recursive: true });
  const name = randomUUID() + '.' + extension;
  await writeFile(join(directory, name), bytes, { flag: 'wx' });
  return demoUploadUrl + name;
}

const names = ['Adira', 'Anya', 'Bayu', 'Dara', 'Elio', 'Kirana', 'Laras', 'Nara', 'Radit', 'Tara'];
const videos = [
  ['Di balik bukit', 'mountain', 24800], ['Garis kota', 'city', 18500],
  ['Pasang surut', 'coast', 15200], ['Cahaya di utara', 'snow', 9700],
  ['Di antara pepohonan', 'forest', 1420], ['Langit terakhir', 'dunes', 890],
  ['Ruang dan bentuk', 'building', 2150], ['Jalan menuju laut', 'ocean', 1050],
  ['Menyusuri danau', 'lake', 660], ['Pagi di lembah', 'valley', 320],
];

export async function demoDatabase(directory) {
  let fresh = !directory;
  if (directory) {
    await mkdir(directory, { recursive: true });
    try { await access(directory + '/PG_VERSION'); } catch { fresh = true; }
  }
  const db = new PGlite(directory);
  await initialize(db);
  if (!fresh) return db;
  const ids = [];
  for (const [index, name] of names.entries()) {
    const { rows } = await db.query('INSERT INTO model(name, photo) VALUES ($1, $2) RETURNING id', [
      name, index < 7 ? '/demo/model-' + (index + 1) + '.jpg' : null,
    ]);
    ids.push(rows[0].id);
  }
  for (const [index, [title, image, views]] of videos.entries()) {
    await db.query(
      'INSERT INTO video(title, model_id, url_video, url_thumbnail, views, status, released_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [title, ids[index], '/demo/sample.mp4', '/demo/' + image + '.jpg', views, 'published',
        new Date(Date.UTC(2026, 10, 15 + index, 5)).toISOString()],
    );
  }
  await db.query("INSERT INTO video(title, model_id) VALUES ('Draf latihan', $1)", [ids[0]]);
  await db.query(`INSERT INTO video(title, model_id, url_video, url_thumbnail, status, released_at)
    VALUES ('Rilis mendatang',$1,'/demo/sample.mp4','/demo/coast.jpg','published',now() + interval '1 year')`, [ids[1]]);
  return db;
}

export function demoMedia(directory = demoUploads) {
  function validate(value, kind) {
    const ext = kind === 'video' ? 'mp4' : '(?:jpg|jpeg|png|webp|avif)';
    if (!new RegExp('^(?:/demo/|/api/demo-media/)[a-z0-9-]+\\.' + ext + '$', 'i').test(value)) {
      throw new HttpError(400, 'Choose a file or use a demo media URL.');
    }
  }
  return {
    validate,
    async verify(value, kind) {
      validate(value, kind);
      const file = value.startsWith(demoUploadUrl) ? join(directory, value.slice(demoUploadUrl.length)) : join(demoAssets, value.slice('/demo/'.length));
      try { await access(file); }
      catch { throw new HttpError(400, 'The demo file is unavailable.'); }
    },
    async sign(value) { return { url: value, expiresAt: null }; },
  };
}

export function demoAuth() {
  const tokens = new Map();
  return {
    login(email, password) {
      if (email !== 'admin@airchive.local' || password !== 'airchive-demo') {
        throw new HttpError(401, 'The demo email or password is incorrect.');
      }
      const token = randomBytes(32).toString('hex');
      tokens.set(token, Date.now() + 8 * 60 * 60 * 1000);
      return { token, email };
    },
    async authorize(token) {
      return tokens.get(token) > Date.now();
    },
    logout(token) {
      tokens.delete(token);
    },
  };
}
