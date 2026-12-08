import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { createApp } from './app.js';
import { cloudDatabase } from './db.js';
import { demoAuth, demoDatabase, demoMedia } from './demo.js';
import { cloudMedia, HttpError } from './media.js';

const demo = process.argv.includes('--demo');
if (demo && process.env.NODE_ENV === 'production') throw new Error('Mode demo hanya berjalan secara lokal.');

const { PORT, FRONTEND_ORIGIN, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, ADMIN_USER_ID, RENDER } = process.env;
if (RENDER && !FRONTEND_ORIGIN) throw new Error('FRONTEND_ORIGIN wajib diisi di Render.');
if (!demo && (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY || !ADMIN_USER_ID)) {
  throw new Error('Konfigurasi autentikasi Supabase belum lengkap.');
}

const media = demo ? demoMedia() : cloudMedia();
const db = demo ? await demoDatabase(fileURLToPath(new URL('../demo-data', import.meta.url))) : cloudDatabase();
if (!demo) {
  db.on('error', error => console.error('Koneksi PostgreSQL terputus:', error.code || error.name));
  await db.query('SELECT 1 FROM public.model LIMIT 1');
}

const supabase = demo ? null : createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});
const auth = demo ? demoAuth() : {
  async authorize(token) {
    const { data, error } = await supabase.auth.getUser(token);
    if (error?.status >= 500) throw new HttpError(503, 'Sign-in is temporarily unavailable. Try again.');
    return !error && data.user?.id === ADMIN_USER_ID;
  },
};

const app = createApp({ db, media, auth, demo, origin: FRONTEND_ORIGIN, trustProxy: Boolean(RENDER) });
const host = demo || !RENDER ? '127.0.0.1' : '0.0.0.0';
const port = Number(PORT || 3001);
app.listen(port, host, () => console.log('API Airchive siap di http://' + host + ':' + port));
