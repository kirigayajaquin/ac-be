import express from 'express';
import cors from 'cors';
import { rateLimit } from 'express-rate-limit';
import { HttpError } from './media.js';
import { demoAssets, demoUploads, demoUploadUrl, saveDemoUpload } from './demo.js';
import { cloudUploads, imgBBUrl, imageLimit, validateImage, validateVideoSize, verifyImgBB, videoLimit } from './uploads.js';
import { isReportMonth, reportingTimeZone } from './reporting.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const live = "status = 'published' AND released_at <= now()";
const videoFields = 'v.id, v.title, v.model_id, m.name AS model_name, v.url_thumbnail, v.views, v.released_at';
const videoJoin = 'FROM video v JOIN model m ON m.id = v.model_id';
const videoSearch = '(strpos(lower(v.title), lower($1)) > 0 OR strpos(lower(m.name), lower($1)) > 0)';
const latest = 'v.released_at DESC, v.id DESC';
const queryLimit = (limit, minutes) => rateLimit({
  limit, windowMs: minutes * 60_000, standardHeaders: 'draft-8', legacyHeaders: false,
  message: { error: 'Too many requests. Try again later.' },
});

function id(value, status = 404) {
  if (typeof value !== 'string' || !uuid.test(value)) {
    throw new HttpError(status, status === 404 ? 'The requested item was not found.' : 'Select an available model.');
  }
  return value.toLowerCase();
}

function field(value, max, message, required = false) {
  const input = typeof value === 'string' ? value.trim() : '';
  if ((required && !input) || input.length > max || (value != null && typeof value !== 'string')) {
    throw new HttpError(400, message);
  }
  return input;
}

function paginate(query, perPage = 8) {
  const raw = Number(query.page ?? 1);
  const page = Number.isInteger(raw) && raw >= 1 && raw <= 100000 ? raw : 1;
  const q = field(query.q, 180, 'Search terms must be 180 characters or fewer.');
  return { page, q, limit: perPage, offset: (page - 1) * perPage };
}

function requiredRow(row) {
  if (!row) throw new HttpError(404, 'The requested item was not found.');
  return row;
}

export function createApp({ db, media, auth, demo = false, origin, trustProxy = false,
  uploads = cloudUploads(), demoUploadDirectory = demoUploads }) {
  const app = express();
  app.disable('x-powered-by');
  if (trustProxy) app.set('trust proxy', 1);
  if (origin) app.use(cors({ origin, methods: ['GET', 'POST', 'PATCH', 'DELETE'], allowedHeaders: ['Content-Type', 'Authorization'] }));
  app.use(express.json({ limit: '48kb' }));
  if (demo) {
    app.use('/demo', express.static(demoAssets));
    app.use(demoUploadUrl, express.static(demoUploadDirectory));
  }
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.get('/api/config', (_req, res) => res.json({ demo }));
  const loginLimit = queryLimit(20, 10);
  if (demo) {
    app.post('/api/demo/login', loginLimit, async (req, res) => {
      const { token } = await auth.login(req.body?.email, req.body?.password);
      res.set('Cache-Control', 'no-store').json({ token });
    });
  }

  const api = express.Router();
  app.use('/api', api);

  async function image(value) {
    if (!value) return null;
    return imgBBUrl(value) || (await media.sign(value, 'image')).url;
  }
  const videoCard = async row => ({ ...row, views: Number(row.views), url_thumbnail: await image(row.url_thumbnail) });
  const modelCard = async row => ({ ...row, photo: await image(row.photo) });

  async function list(select, from, where, params, order, { page, limit, offset }, format) {
    const [data, count] = await Promise.all([
      db.query(`SELECT ${select} ${from} WHERE ${where} ORDER BY ${order}
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]),
      db.query(`SELECT count(*)::int AS total ${from} WHERE ${where}`, params),
    ]);
    return { items: await Promise.all(data.rows.map(format)), page, perPage: limit, total: count.rows[0].total };
  }

  api.get('/videos/popular', async (_req, res) => {
    const { rows } = await db.query(`SELECT ${videoFields} ${videoJoin} WHERE v.${live}
      ORDER BY v.views DESC, ${latest} LIMIT 4`);
    res.json({ items: await Promise.all(rows.map(videoCard)) });
  });

  api.get('/videos', async (req, res) => {
    const paging = paginate(req.query);
    res.json(await list(videoFields, videoJoin, `v.${live} AND ${videoSearch}`,
      [paging.q], latest, paging, videoCard));
  });

  api.post('/videos/lookup', async (req, res) => {
    const values = req.body?.ids;
    if (!Array.isArray(values) || values.length > 50 || values.some(value => typeof value !== 'string' || !uuid.test(value))) {
      throw new HttpError(400, 'Send up to 50 valid video IDs.');
    }
    const ids = [...new Set(values.map(value => value.toLowerCase()))];
    const { rows } = await db.query(`SELECT ${videoFields} ${videoJoin} WHERE v.${live} AND v.id = ANY($1::uuid[])`, [ids]);
    const byId = new Map(rows.map(row => [row.id, row]));
    res.json({ items: await Promise.all(ids.filter(value => byId.has(value)).map(value => videoCard(byId.get(value)))) });
  });

  api.get('/videos/:id', async (req, res) => {
    const { rows } = await db.query(`SELECT ${videoFields} ${videoJoin} WHERE v.id=$1 AND v.${live}`, [id(req.params.id)]);
    res.json(await videoCard(requiredRow(rows[0])));
  });

  api.get('/videos/:id/playback', async (req, res) => {
    const { rows } = await db.query(`SELECT url_video FROM video WHERE id=$1 AND ${live}`, [id(req.params.id)]);
    res.set('Cache-Control', 'no-store').json(await media.sign(requiredRow(rows[0]).url_video, 'video'));
  });

  api.post('/videos/:id/views', queryLimit(180, 1), async (req, res) => {
    const { rows } = await db.query(`WITH counted AS (
      UPDATE video SET views=views+1 WHERE id=$1 AND ${live} RETURNING id, views
    ), local_clock AS (
      SELECT now() AT TIME ZONE $2 AS local_time
    ), daily AS (
      INSERT INTO public.daily_video_views(view_date, views)
      SELECT local_time::date, 1 FROM counted CROSS JOIN local_clock
      ON CONFLICT (view_date) DO UPDATE SET views=daily_video_views.views+1
    ), monthly AS (
      INSERT INTO public.monthly_video_views(view_month, video_id, views)
      SELECT date_trunc('month', local_time)::date, id, 1 FROM counted CROSS JOIN local_clock
      ON CONFLICT (view_month, video_id) DO UPDATE SET views=monthly_video_views.views+1
    )
    SELECT views FROM counted`, [id(req.params.id), reportingTimeZone]);
    res.json({ views: Number(requiredRow(rows[0]).views) });
  });

  api.get('/models', async (req, res) => {
    const paging = paginate(req.query);
    const fields = `m.id, m.name, m.photo,
      (SELECT count(*)::int FROM video v WHERE v.model_id = m.id AND v.${live}) AS video_count`;
    res.json(await list(fields, 'FROM model m', 'strpos(lower(m.name), lower($1)) > 0',
      [paging.q], 'm.name ASC, m.id ASC', paging, modelCard));
  });

  api.get('/models/:id/videos', async (req, res) => {
    const modelId = id(req.params.id);
    const paging = paginate(req.query);
    const { rows } = await db.query('SELECT id, name FROM model WHERE id=$1', [modelId]);
    const model = requiredRow(rows[0]);
    const videos = await list(videoFields, videoJoin, `v.model_id=$1 AND v.${live}`,
      [modelId], latest, paging, videoCard);
    res.json({ model, ...videos });
  });

  const admin = express.Router();
  api.use('/admin', admin);
  admin.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  admin.post('/login', loginLimit, async (req, res) => {
    const email = field(req.body?.email, 320, 'Enter a valid email address.', true);
    const password = req.body?.password;
    if (typeof password !== 'string' || !password) throw new HttpError(400, 'Enter a password.');
    res.json(await auth.login(email, password));
  });
  admin.post('/refresh', queryLimit(60, 1), async (req, res) => {
    if (demo) throw new HttpError(401, 'Your session has expired. Sign in again.');
    const refreshToken = field(req.body?.refreshToken, 4096, 'Enter a valid refresh token.', true);
    res.json(await auth.refresh(refreshToken));
  });
  admin.use(async (req, res, next) => {
    const token = req.get('authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
    if (!token) throw new HttpError(401, 'Sign in as an admin to continue.');
    if (!await auth.authorize(token)) throw new HttpError(403, 'This account does not have admin access.');
    res.locals.adminToken = token;
    next();
  });
  admin.get('/session', (_req, res) => res.json({ admin: true }));
  admin.post('/logout', async (_req, res) => {
    await auth.logout(res.locals.adminToken);
    res.sendStatus(204);
  });

  admin.get('/analytics/views', async (req, res) => {
    const month = req.query.month ?? null;
    if (month !== null && !isReportMonth(month)) throw new HttpError(400, 'Enter a valid month (YYYY-MM).');
    const { rows: [report] } = await db.query(`WITH local_clock AS (
      SELECT now() AT TIME ZONE $2 AS local_time
    ), bounds AS (
      SELECT coalesce(($1::text || '-01')::date, date_trunc('month', local_time)::date) AS first_day,
        local_time::date AS today FROM local_clock
    ), daily AS (
      SELECT to_char(day, 'YYYY-MM-DD') AS date, coalesce(v.views, 0) AS views
      FROM bounds b CROSS JOIN LATERAL generate_series(
        b.first_day::timestamp,
        least(b.today::timestamp, b.first_day + interval '1 month' - interval '1 day'),
        interval '1 day'
      ) AS dates(day)
      LEFT JOIN public.daily_video_views v ON v.view_date = day::date
    ), top_videos AS (
      SELECT v.id, v.title, m.name AS model_name, monthly.views
      ${videoJoin}
      JOIN public.monthly_video_views monthly ON monthly.video_id = v.id
      JOIN bounds b ON b.first_day = monthly.view_month
      ORDER BY monthly.views DESC, v.title, v.id
      LIMIT 10
    )
    SELECT to_char(first_day, 'YYYY-MM') AS month,
      coalesce((SELECT json_agg(daily ORDER BY date DESC) FROM daily), '[]'::json) AS items,
      coalesce((SELECT json_agg(top_videos ORDER BY views DESC, title, id) FROM top_videos), '[]'::json) AS "topVideos"
    FROM bounds WHERE first_day <= today`, [month, reportingTimeZone]);
    if (!report) throw new HttpError(400, 'Choose the current month or an earlier month.');
    res.json({ ...report, total: report.items.reduce((sum, row) => sum + row.views, 0) });
  });

  const uploadLimit = queryLimit(40, 10);
  admin.post('/uploads/video', uploadLimit, async (req, res) => {
    const { size, name } = req.body ?? {};
    validateVideoSize(size);
    if (typeof name !== 'string' || !/\.mp4$/i.test(name)) throw new HttpError(400, 'Choose an MP4 file.');
    res.json(demo ? { local: true } : await uploads.prepareVideo({ size, name }));
  });
  admin.post(['/uploads/thumbnail', '/uploads/model-photo'], uploadLimit, express.raw({ type: () => true, limit: imageLimit }), async (req, res) => {
    const type = req.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    const value = demo ? await saveDemoUpload(req.body, validateImage(req.body, type), demoUploadDirectory)
      : await uploads.image(req.body, type);
    res.status(201).json({ value });
  });
  if (demo) {
    admin.post('/uploads/demo-video', uploadLimit, express.raw({ type: 'video/mp4', limit: videoLimit }), async (req, res) => {
      const file = req.body;
      if (!Buffer.isBuffer(file) || file.toString('ascii', 4, 8) !== 'ftyp') throw new HttpError(400, 'Choose a valid MP4 file.');
      validateVideoSize(file.length);
      res.status(201).json({ value: await saveDemoUpload(file, 'mp4', demoUploadDirectory) });
    });
  }

  const selectModels = `SELECT m.*, (SELECT count(*)::int FROM video v WHERE v.model_id=m.id) AS video_count FROM model m`;
  admin.get('/models/options', async (_req, res) => {
    const { rows } = await db.query('SELECT id, name FROM model ORDER BY name, id');
    res.json({ items: rows });
  });
  admin.get('/models', async (req, res) => {
    const paging = paginate(req.query, 20);
    res.json(await list('m.*', 'FROM (' + selectModels + ') AS m',
      'strpos(lower(m.name), lower($1)) > 0', [paging.q], 'm.name, m.id', paging,
      async row => ({ ...row, photo_preview: await image(row.photo) })));
  });
  admin.get('/models/:id', async (req, res) => {
    const { rows } = await db.query(selectModels + ' WHERE m.id=$1', [id(req.params.id)]);
    res.json(requiredRow(rows[0]));
  });

  async function saveModel(req, res) {
    const name = field(req.body?.name, 120, 'Enter a model name of up to 120 characters.', true);
    const address = field(req.body?.photo, 2048, 'The photo URL is too long.') || null;
    const external = imgBBUrl(address);
    if (address && !external) await media.verify(address, 'image');
    const photo = external || address;
    const modelId = req.params.id ? id(req.params.id) : null;
    const { rows } = modelId
      ? await db.query('UPDATE model SET name=$1,photo=$2 WHERE id=$3 RETURNING *', [name, photo, modelId])
      : await db.query('INSERT INTO model(name,photo) VALUES($1,$2) RETURNING *', [name, photo]);
    res.status(modelId ? 200 : 201).json(requiredRow(rows[0]));
  }
  admin.post('/models', saveModel);
  admin.patch('/models/:id', saveModel);
  admin.delete('/models/:id', async (req, res) => {
    const modelId = id(req.params.id);
    try {
      const { rows } = await db.query('DELETE FROM model WHERE id=$1 RETURNING id', [modelId]);
      requiredRow(rows[0]);
    } catch (error) {
      if (error.code !== '23503') throw error;
      const { rows } = await db.query('SELECT count(*)::int AS count FROM video WHERE model_id=$1', [modelId]);
      const { count } = rows[0];
      const videos = count === 1 ? 'video' : 'videos';
      throw new HttpError(409, `This model is linked to ${count} ${videos}. Reassign the ${videos} before deleting the model.`);
    }
    res.sendStatus(204);
  });

  admin.get('/videos', async (req, res) => {
    const paging = paginate(req.query, 20);
    const status = req.query.status || '';
    if (!['', 'draft', 'published'].includes(status)) throw new HttpError(400, 'Invalid video status.');
    res.json(await list('v.*, m.name AS model_name', videoJoin,
      `${videoSearch} AND ($2 = '' OR v.status=$2)`,
      [paging.q, status], 'v.released_at DESC NULLS LAST, v.id DESC', paging,
      async row => ({ ...row, views: Number(row.views), thumbnail_preview: await image(row.url_thumbnail) })));
  });
  admin.post('/videos/preview', async (req, res) => {
    const video = field(req.body?.url_video, 2048, 'Enter a video URL.', true);
    await media.verify(video, 'video');
    res.json(await media.sign(video, 'video'));
  });
  admin.get('/videos/:id', async (req, res) => {
    const { rows } = await db.query('SELECT * FROM video WHERE id=$1', [id(req.params.id)]);
    res.json(requiredRow(rows[0]));
  });

  async function saveVideo(req, res) {
    const body = req.body || {};
    const videoId = req.params.id ? id(req.params.id) : null;
    const title = field(body.title, 180, 'Enter a video title of up to 180 characters.', true);
    const model = id(body.model_id, 400);
    const status = body.status ?? 'draft';
    if (!['draft', 'published'].includes(status)) throw new HttpError(400, 'Invalid video status.');
    const video = field(body.url_video, 2048, 'The video URL is too long.') || null;
    const thumbnail = field(body.url_thumbnail, 2048, 'The thumbnail URL is too long.') || null;
    if (video) media.validate(video, 'video');
    const externalThumbnail = imgBBUrl(thumbnail);
    if (thumbnail && !externalThumbnail) media.validate(thumbnail, 'image');
    const rawDate = field(body.released_at, 40, 'Enter a valid release date.');
    const date = rawDate ? new Date(rawDate) : null;
    if (date && !Number.isFinite(date.getTime())) throw new HttpError(400, 'Enter a valid release date.');
    if (status === 'published') {
      if (!video || !thumbnail || !date) throw new HttpError(400, 'Enter a video URL, thumbnail URL, and release date before publishing.');
      await Promise.all([media.verify(video, 'video'), externalThumbnail ? verifyImgBB(externalThumbnail) : media.verify(thumbnail, 'image')]);
    }
    const values = [title, model, video, externalThumbnail || thumbnail, status, date?.toISOString() ?? null];
    try {
      const { rows } = videoId
        ? await db.query(`UPDATE video SET title=$1,model_id=$2,url_video=$3,url_thumbnail=$4,status=$5,released_at=$6
          WHERE id=$7 RETURNING *`, [...values, videoId])
        : await db.query(`INSERT INTO video(title,model_id,url_video,url_thumbnail,status,released_at)
          VALUES($1,$2,$3,$4,$5,$6) RETURNING *`, values);
      res.status(videoId ? 200 : 201).json(requiredRow(rows[0]));
    } catch (error) {
      if (error.code === '23503') throw new HttpError(400, 'This model is no longer available.');
      throw error;
    }
  }
  admin.post('/videos', saveVideo);
  admin.patch('/videos/:id', saveVideo);
  admin.post('/videos/:id/draft', async (req, res) => {
    const { rows } = await db.query("UPDATE video SET status='draft' WHERE id=$1 RETURNING id", [id(req.params.id)]);
    res.json(requiredRow(rows[0]));
  });
  admin.delete('/videos/:id', async (req, res) => {
    const { rows } = await db.query('DELETE FROM video WHERE id=$1 RETURNING id', [id(req.params.id)]);
    requiredRow(rows[0]);
    res.sendStatus(204);
  });

  app.use((_req, res) => res.status(404).json({ error: 'The requested endpoint was not found.' }));
  app.use((error, _req, res, _next) => {
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
    if (error.status === 413) return res.status(413).json({ error: 'The file or request exceeds the size limit.' });
    if (error.status === 400) return res.status(400).json({ error: 'Invalid request data.' });
    console.error('Airchive API:', error.code || error.name);
    res.status(500).json({ error: 'Something went wrong on the server. Try again.' });
  });
  return app;
}
