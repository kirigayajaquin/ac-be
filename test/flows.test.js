import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { demoAssets, demoAuth, demoDatabase, demoMedia } from '../src/demo.js';

let db;
let server;
let base;
let uploadDirectory;

before(async () => {
  db = await demoDatabase();
  uploadDirectory = await mkdtemp(join(tmpdir(), 'airchive-test-uploads-'));
  server = createApp({ db, media: demoMedia(uploadDirectory), auth: demoAuth(), demo: true,
    demoUploadDirectory: uploadDirectory }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await db?.close();
  if (uploadDirectory) {
    for (const name of await readdir(uploadDirectory)) await unlink(join(uploadDirectory, name));
    await rmdir(uploadDirectory);
  }
});

async function request(path, { method = 'GET', body, bytes, token, headers } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...headers,
    },
    body: body === undefined ? bytes : JSON.stringify(body),
  });
  const data = res.headers.get('content-type')?.includes('application/json') ? await res.json() : await res.arrayBuffer();
  return { status: res.status, data, headers: res.headers };
}

test('katalog mengecualikan draf dan rilis mendatang serta menghitung pagination dan tayangan', async () => {
  const popular = (await request('/api/videos/popular')).data.items;
  assert.equal(popular.length, 4);
  assert.equal(popular[0].title, 'Di balik bukit');
  assert.equal(popular[0].url_video, undefined);

  const recent = (await request('/api/videos')).data;
  assert.equal(recent.total, 10);
  assert.equal(recent.items.length, 8);
  assert.equal(recent.items[0].title, 'Pagi di lembah');
  assert.equal((await request('/api/videos?page=2')).data.items.length, 2);
  assert.equal((await request('/api/videos?q=BOOKEND')).data.total, 0);
  assert.equal((await request('/api/videos?q=Garis')).data.total, 1);
  const byModel = (await request('/api/videos?q=%20aNy%20')).data;
  assert.equal(byModel.total, 1);
  assert.deepEqual(byModel.items.map(({ title, model_name }) => ({ title, model_name })),
    [{ title: 'Garis kota', model_name: 'Anya' }]);
  const models = (await request('/api/models')).data.items;
  assert.equal(models.length, 8);
  assert.equal(models.find(model => model.name === 'Adira').video_count, 1);
  const anya = (await request('/api/models?q=anya')).data.items[0];
  assert.equal(anya.name, 'Anya');
  assert.equal(anya.video_count, 1);

  const unpublished = (await db.query("SELECT id FROM video WHERE status='draft' OR released_at > now()")).rows;
  const ids = [popular[2].id, unpublished[0].id, popular[0].id, unpublished[1].id, popular[2].id];
  const lookup = await request('/api/videos/lookup', { method: 'POST', body: { ids } });
  assert.deepEqual(lookup.data.items.map(item => item.id), [popular[2].id, popular[0].id]);
  for (const { id } of unpublished) {
    assert.equal((await request('/api/videos/' + id)).status, 404);
    assert.equal((await request('/api/videos/' + id + '/playback')).status, 404);
  }

  const path = '/api/videos/' + popular[0].id;
  const source = await request(path + '/playback');
  assert.equal(source.headers.get('cache-control'), 'no-store');
  const media = await request(source.data.url, { headers: { Range: 'bytes=0-99' } });
  assert.equal(media.status, 206);
  assert.equal(media.data.byteLength, 100);
  const views = await Promise.all([request(path + '/views', { method: 'POST' }), request(path + '/views', { method: 'POST' })]);
  assert.deepEqual(views.map(result => result.data.views).sort(), [24801, 24802]);
});

test('analytics mencatat view atomik dan mengurutkan video dalam bulan WIB yang dipilih', async () => {
  const reportPath = '/api/admin/analytics/views';
  assert.equal((await request(reportPath)).status, 401);
  const { data: { token } } = await request('/api/demo/login', {
    method: 'POST', body: { email: 'admin@airchive.local', password: 'airchive-demo' },
  });
  assert.equal((await request(reportPath + '?month=2024-13', { token })).status, 400);
  assert.equal((await request(reportPath + '?month=9999-01', { token })).status, 400);
  const before = (await request(reportPath, { token })).data;
  const today = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format();
  assert.equal(before.month, today.slice(0, 7));
  assert.equal(before.items.length, Number(today.slice(-2)));
  assert.equal(before.items[0].date, today);

  const [video, other] = (await request('/api/videos/popular')).data.items;
  const viewPath = '/api/videos/' + video.id + '/views';
  const views = await Promise.all([request(viewPath, { method: 'POST' }), request(viewPath, { method: 'POST' })]);
  assert.deepEqual(views.map(result => result.data.views).sort((a, b) => a - b), [video.views + 1, video.views + 2]);
  const { rows: [draft] } = await db.query("SELECT id FROM video WHERE status='draft' LIMIT 1");
  assert.equal((await request('/api/videos/' + draft.id + '/views', { method: 'POST' })).status, 404);
  const current = (await request(reportPath, { token })).data;
  assert.equal(current.total, before.total + 2);
  assert.equal(current.topVideos[0].id, video.id);
  assert.equal(current.topVideos[0].views, before.topVideos[0].views + 2);

  await db.query(`INSERT INTO public.daily_video_views(view_date, views)
    VALUES ('2024-02-29', 8), ('2024-02-01', 2), ('2024-03-01', 6)`);
  await db.query(`INSERT INTO public.monthly_video_views(view_month, video_id, views)
    VALUES ('2024-02-01', $1, 3), ('2024-02-01', $2, 7), ('2024-03-01', $1, 6)`, [video.id, other.id]);
  const february = (await request(reportPath + '?month=2024-02', { token })).data;
  assert.equal(february.month, '2024-02');
  assert.equal(february.items.length, 29);
  assert.deepEqual(february.items[0], { date: '2024-02-29', views: 8 });
  assert.deepEqual(february.items[1], { date: '2024-02-28', views: 0 });
  assert.deepEqual(february.items.at(-1), { date: '2024-02-01', views: 2 });
  assert.equal(february.total, 10);
  assert.deepEqual(february.topVideos.map(row => [row.id, row.views]), [[other.id, 7], [video.id, 3]]);
  const march = (await request(reportPath + '?month=2024-03', { token })).data;
  assert.equal(march.total, 6);
  assert.deepEqual(march.topVideos.map(row => [row.id, row.views]), [[video.id, 6]]);
});

test('halaman model dan pencarian membagi video yang sudah tayang dari terbaru', async () => {
  const { rows: [model] } = await db.query("INSERT INTO model(name) VALUES ('Model pagination') RETURNING id, name");
  try {
    const path = '/api/models/' + model.id + '/videos';
    const empty = await request(path);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.data, { model, items: [], page: 1, perPage: 8, total: 0 });
    await db.query(`INSERT INTO video(title, model_id, url_video, url_thumbnail, status, released_at)
      SELECT 'Video ' || n, $1, '/demo/sample.mp4', '/demo/coast.jpg', 'published', now() - n * interval '1 day'
      FROM generate_series(-1, 9) AS n WHERE n <> 0`, [model.id]);
    await db.query("INSERT INTO video(title, model_id) VALUES ('Video draf', $1)", [model.id]);

    const first = await request(path);
    assert.equal(first.status, 200);
    assert.deepEqual(first.data.model, model);
    assert.equal(first.data.total, 9);
    assert.deepEqual(first.data.items.map(item => item.title),
      Array.from({ length: 8 }, (_, index) => 'Video ' + (index + 1)));
    assert.ok(first.data.items.every(item => item.model_id === model.id && item.url_video === undefined));

    const second = await request(path + '?page=2');
    assert.equal(second.data.page, 2);
    assert.deepEqual(second.data.items.map(item => item.title), ['Video 9']);
    for (const search of ['/api/videos?q=vIdEo', '/api/videos?q=pAgInAtIoN']) {
      assert.deepEqual((await request(search)).data, {
        items: first.data.items, page: 1, perPage: 8, total: 9,
      });
      assert.deepEqual((await request(search + '&page=2')).data, {
        items: second.data.items, page: 2, perPage: 8, total: 9,
      });
    }

    assert.equal((await request('/api/models/00000000-0000-0000-0000-000000000000/videos')).status, 404);
  } finally {
    await db.query('DELETE FROM video WHERE model_id=$1', [model.id]);
    await db.query('DELETE FROM model WHERE id=$1', [model.id]);
  }
});

test('admin dapat membuat, menerbitkan, dan menarik video dengan relasi model yang terlindungi', async () => {
  const endpoint = '/api/admin';
  assert.equal((await request(endpoint + '/models')).status, 401);
  assert.equal((await request(endpoint + '/models', { token: 'fake' })).status, 403);
  const { data: { token } } = await request('/api/demo/login', {
    method: 'POST', body: { email: 'admin@airchive.local', password: 'airchive-demo' },
  });
  const models = await request(endpoint + '/models', { token });
  assert.equal(models.status, 200);
  assert.equal(models.data.total, 10);
  const model = await request(endpoint + '/models', { token, method: 'POST', body: { name: 'Model uji' } });
  assert.equal(model.status, 201);
  const fields = { title: 'Video uji', model_id: model.data.id };
  const video = await request(endpoint + '/videos', { token, method: 'POST', body: fields });
  assert.equal(video.status, 201);
  assert.equal(video.data.status, 'draft');
  const modelSearch = endpoint + '/videos?q=mOdEl';
  const drafts = (await request(modelSearch + '&status=draft', { token })).data;
  assert.equal(drafts.total, 1);
  assert.deepEqual(drafts.items.map(row => row.id), [video.data.id]);
  assert.equal((await request(modelSearch + '&status=published', { token })).data.total, 0);
  const admin = endpoint + '/videos/' + video.data.id;
  const user = '/api/videos/' + video.data.id;
  const modelPath = endpoint + '/models/' + model.data.id;
  assert.equal((await request(modelPath, { token, method: 'DELETE' })).status, 409);
  assert.equal((await request(admin, { token, method: 'PATCH', body: { ...fields, status: 'published' } })).status, 400);
  assert.equal((await request(admin, { token })).data.status, 'draft');

  assert.equal((await request(endpoint + '/uploads/video', { method: 'POST' })).status, 401);
  const sample = name => readFile(join(demoAssets, name));
  const mp4 = await sample('sample.mp4');
  const jpeg = await sample('mountain.jpg');
  const prepared = await request(endpoint + '/uploads/video', { token, method: 'POST', body: { name: 'uji.mp4', size: mp4.length } });
  assert.equal(prepared.data.local, true);
  assert.equal((await request(endpoint + '/uploads/thumbnail', { token, method: 'POST',
    bytes: 'bukan gambar', headers: { 'Content-Type': 'image/jpeg' } })).status, 400);
  const uploadVideo = await request(endpoint + '/uploads/demo-video', { token, method: 'POST',
    bytes: mp4, headers: { 'Content-Type': 'video/mp4' } });
  const uploadThumbnail = await request(endpoint + '/uploads/thumbnail', { token, method: 'POST',
    bytes: jpeg, headers: { 'Content-Type': 'image/jpeg' } });
  assert.equal(uploadVideo.status, 201);
  assert.equal(uploadThumbnail.status, 201);
  const body = { ...fields, status: 'published', released_at: '2026-11-01T00:00:00Z',
    url_video: uploadVideo.data.value, url_thumbnail: uploadThumbnail.data.value };
  assert.equal((await request(endpoint + '/videos/preview', { token, method: 'POST', body })).status, 200);
  assert.equal((await request(admin, { token, method: 'PATCH', body })).status, 200);
  assert.equal((await request(user)).data.model_name, 'Model uji');
  const published = (await request(modelSearch + '&status=published', { token })).data;
  assert.deepEqual(published.items.map(row => row.id), [video.data.id]);
  assert.equal((await request(modelSearch + '&status=draft', { token })).data.total, 0);
  assert.equal((await request(body.url_thumbnail)).headers.get('content-type'), 'image/jpeg');
  assert.equal((await request(body.url_video, { headers: { Range: 'bytes=0-99' } })).status, 206);
  assert.equal((await request(admin + '/draft', { token, method: 'POST' })).status, 200);
  assert.equal((await request(user)).status, 404);
  assert.equal((await request(admin, { token, method: 'DELETE' })).status, 204);
  assert.equal((await request(modelPath, { token, method: 'DELETE' })).status, 204);
});

test('foto model dapat diunggah, diganti dengan alamat ImgBB, dan ditampilkan di katalog', async () => {
  const endpoint = '/api/admin';
  const upload = endpoint + '/uploads/model-photo';
  assert.equal((await request(upload, { method: 'POST' })).status, 401);
  const { data: { token } } = await request('/api/demo/login', {
    method: 'POST', body: { email: 'admin@airchive.local', password: 'airchive-demo' },
  });
  const jpeg = await readFile(join(demoAssets, 'model-1.jpg'));
  const result = await request(upload, { token, method: 'POST', bytes: jpeg, headers: { 'Content-Type': 'image/jpeg' } });
  assert.equal(result.status, 201);
  assert.equal((await request(result.data.value)).headers.get('content-type'), 'image/jpeg');

  const name = 'Model foto uji';
  const created = await request(endpoint + '/models', { token, method: 'POST', body: { name, photo: result.data.value } });
  assert.equal(created.status, 201);
  const route = endpoint + '/models/' + created.data.id;
  const photo = 'https://i.ibb.co/example/foto.jpg';
  assert.equal((await request(route, { token, method: 'PATCH', body: { name, photo } })).status, 200);
  const publicList = await request('/api/models?q=Model%20foto%20uji');
  assert.equal(publicList.data.items[0].photo, photo);
  assert.equal(publicList.data.items[0].video_count, 0);
  const adminList = await request(endpoint + '/models?q=Model%20foto%20uji', { token });
  assert.equal(adminList.data.items[0].photo_preview, photo);
  const foreign = await request(route, { token, method: 'PATCH', body: { name, photo: 'https://i.ibb.co.example.org/foto.jpg' } });
  assert.equal(foreign.status, 400);
  assert.equal((await request(route, { token })).data.photo, photo);
  assert.equal((await request(route, { token, method: 'DELETE' })).status, 204);
});
