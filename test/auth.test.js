import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { createApp } from '../src/app.js';
import { cloudAuth } from '../src/auth.js';

async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return 'http://127.0.0.1:' + server.address().port;
}

test('API Airchive menangani login admin, rotasi sesi, dan logout lewat Supabase', async t => {
  const admin = { id: 'admin-id', email: 'admin@example.test' };
  const other = { id: 'other-id', email: 'other@example.test' };
  const key = 'test-publishable-key';
  const supabase = express();
  supabase.use(express.json());
  const sessions = new Map();
  let sequence = 0;

  function sessionResponse(user, res) {
    const number = ++sequence;
    const token = 'access-' + number;
    const refreshToken = 'refresh-' + number;
    sessions.set(token, { user, refreshToken });
    res.json({ access_token: token, refresh_token: refreshToken, expires_in: 3600, token_type: 'bearer', user });
  }

  supabase.post('/auth/v1/token', (req, res) => {
    assert.equal(req.get('apikey'), key);
    if (req.query.grant_type === 'password' && req.body.password === 'test-password') {
      const user = [admin, other].find(account => account.email === req.body.email);
      if (user) return sessionResponse(user, res);
    }
    if (req.query.grant_type === 'refresh_token') {
      for (const [token, session] of sessions) {
        if (session.refreshToken !== req.body.refresh_token) continue;
        sessions.delete(token);
        return sessionResponse(session.user, res);
      }
    }
    res.status(400).json({ message: 'Invalid credentials or session.' });
  });
  supabase.get('/auth/v1/user', (req, res) => {
    const session = sessions.get(req.get('authorization')?.slice('Bearer '.length));
    if (session) res.json(session.user);
    else res.status(401).json({ message: 'Invalid access token.' });
  });
  supabase.post('/auth/v1/logout', (req, res) => {
    assert.equal(req.query.scope, 'local');
    sessions.delete(req.get('authorization')?.slice('Bearer '.length));
    res.sendStatus(204);
  });

  const mockUrl = await listen(t, supabase);
  const auth = cloudAuth({ url: mockUrl, key, adminUserId: admin.id });
  const base = await listen(t, createApp({ auth, db: {}, media: {} })) + '/api/admin';
  const post = (path, data, token) => fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(data),
  });
  assert.equal((await post('/login', { email: admin.email, password: 'wrong' })).status, 401);
  const denied = await post('/login', { email: other.email, password: 'test-password' });
  assert.equal(denied.status, 403);
  assert.deepEqual(Object.keys(await denied.json()), ['error']);

  const response = await post('/login', { email: admin.email, password: 'test-password' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const session = await response.json();
  assert.equal(session.email, admin.email);
  assert.ok(session.expiresAt > Date.now() / 1000);
  const checkAccess = token => fetch(base + '/session', { headers: { Authorization: 'Bearer ' + token } });
  assert.equal((await checkAccess(session.token)).status, 200);

  const refresh = await post('/refresh', { refreshToken: session.refreshToken });
  assert.equal(refresh.status, 200);
  const renewed = await refresh.json();
  assert.notEqual(renewed.token, session.token);
  assert.notEqual(renewed.refreshToken, session.refreshToken);
  assert.equal((await checkAccess(renewed.token)).status, 200);
  assert.equal((await post('/logout', {}, renewed.token)).status, 204);
  assert.equal((await post('/refresh', { refreshToken: renewed.refreshToken })).status, 401);
});
