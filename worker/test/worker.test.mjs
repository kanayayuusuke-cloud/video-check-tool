// Tests for the Worker backend. D1 is mocked with node:sqlite; Box HTTP
// calls go through globalThis.fetch, which each test stubs. No network,
// no real secrets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { handleRequest } from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const schema = readFileSync(join(here, '..', 'schema.sql'), 'utf8');
const ORIGIN = 'https://example.github.io';
const sha256Hex = (s) => createHash('sha256').update(s).digest('hex');

// ------------------------------------------------------------- D1 mock -----
function makeDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec(schema);
  const normalize = (params) => params.map((p) => (p === undefined ? null : p));
  const makeStatement = (sql, params = []) => ({
    _sql: sql,
    _params: params,
    bind(...bound) { return makeStatement(sql, normalize(bound)); },
    async first() {
      const row = sqlite.prepare(sql).get(...params);
      return row ? { ...row } : null;
    },
    async all() {
      return { results: sqlite.prepare(sql).all(...params).map((r) => ({ ...r })) };
    },
    async run() {
      const info = sqlite.prepare(sql).run(...params);
      return {
        success: true,
        meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
      };
    },
  });
  return {
    sqlite,
    prepare: (sql) => makeStatement(sql),
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const stmt of statements) out.push(await stmt.run());
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

function makeEnv() {
  return {
    DB: makeDb(),
    BOX_CLIENT_ID: 'test-client-id',
    BOX_CLIENT_SECRET: 'test-client-secret',
    SESSION_SECRET: 'test-session-secret',
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    APP_ORIGIN: `${ORIGIN},http://localhost:8000`,
  };
}

// ------------------------------------------------------------ Box mock -----
// Returns a capture object; installs globalThis.fetch stub.
function stubBox({ user = { id: 'box-user-1', name: 'オーナー太郎', login: 'owner@example.com' } } = {}) {
  const capture = { tokenRequests: [], revokeRequests: [], apiRequests: [], user, failRefresh: false, folderConflict: false };
  const json = (status, body) => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  });
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(String(url));
    const method = options.method || 'GET';
    if (u.href === 'https://api.box.com/oauth2/token' && method === 'POST') {
      const form = Object.fromEntries(new URLSearchParams(options.body));
      capture.tokenRequests.push(form);
      if (form.grant_type === 'authorization_code') {
        assert.equal(form.code, 'auth-code-1');
        assert.equal(form.client_id, 'test-client-id');
        assert.equal(form.client_secret, 'test-client-secret');
        assert.equal(form.redirect_uri, 'https://worker.example.com/auth/box/callback');
        return json(200, {
          access_token: 'box-access-1', refresh_token: 'box-refresh-1', expires_in: 3600,
        });
      }
      if (form.grant_type === 'refresh_token') {
        if (capture.failRefresh) return json(400, { error: 'invalid_grant' });
        return json(200, {
          access_token: 'box-access-2', refresh_token: 'box-refresh-2', expires_in: 3600,
        });
      }
      if (form.grant_type === 'urn:ietf:params:oauth:grant-type:token-exchange') {
        return json(200, { access_token: 'downscoped-token', expires_in: 3600 });
      }
      return json(400, { error: 'unsupported_grant_type' });
    }
    if (u.href === 'https://api.box.com/oauth2/revoke' && method === 'POST') {
      capture.revokeRequests.push(Object.fromEntries(new URLSearchParams(options.body)));
      return json(200, {});
    }
    capture.apiRequests.push({ method, url: u.href, auth: options.headers?.Authorization });
    if (u.pathname === '/2.0/users/me') return json(200, capture.user);
    if (u.pathname === '/2.0/folders' && method === 'POST') {
      if (capture.folderConflict) {
        return json(409, { code: 'item_name_in_use',
          context_info: { conflicts: [{ id: 'existing-folder-9', type: 'folder' }] } });
      }
      return json(201, { id: 'upload-folder-1', name: '動画チェックツール', type: 'folder' });
    }
    if (/^\/2\.0\/folders\/[^/]+\/items$/.test(u.pathname)) {
      return json(200, {
        entries: [
          { type: 'file', id: '111', name: 'a.mp4', size: 100, modified_at: '2026-12-01T00:00:00Z', extension: 'mp4' },
          { type: 'folder', id: '222', name: 'sub', size: 0, modified_at: '2026-12-01T00:00:00Z' },
          { type: 'file', id: '333', name: 'memo.txt', size: 5, modified_at: '2026-12-01T00:00:00Z', extension: 'txt' },
        ],
        next_marker: null,
      });
    }
    if (u.pathname === '/2.0/search') {
      return json(200, {
        entries: [{ type: 'file', id: '111', name: 'a.mp4', size: 100, extension: 'mp4' }],
      });
    }
    const fileMatch = u.pathname.match(/^\/2\.0\/files\/([^/]+)$/);
    if (fileMatch) {
      if ((u.searchParams.get('fields') || '').includes('expiring_embed_link')) {
        return json(200, {
          id: fileMatch[1],
          expiring_embed_link: { url: 'https://app.box.com/embed/s/xyz', expires_in: 3600 },
        });
      }
      return json(200, { id: fileMatch[1], name: 'movie.mp4', size: 12345, extension: 'mp4' });
    }
    return json(404, { code: 'not_found' });
  };
  return capture;
}

// ----------------------------------------------------------- req helper ----
async function req(env, method, path, { body, cookie, csrf, token, displayName, origin = ORIGIN, headers = {} } = {}) {
  const h = { ...headers };
  if (origin) h.Origin = origin;
  if (cookie) h.Cookie = cookie;
  if (csrf) h['X-CSRF-Token'] = csrf;
  if (token) h.Authorization = `Bearer ${token}`;
  if (displayName) h['X-Display-Name'] = encodeURIComponent(displayName);
  let payload;
  if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await handleRequest(
    new Request(`https://worker.example.com${path}`, { method, headers: h, body: payload }), env);
  const text = await res.text();
  let jsonBody = null;
  try { jsonBody = JSON.parse(text); } catch { /* redirects etc. */ }
  return { status: res.status, headers: res.headers, body: jsonBody, text };
}

// Full OAuth login; returns { cookie, csrf, owner }.
async function login(env, expectedName = 'オーナー太郎') {
  const start = await req(env, 'GET', '/auth/box/start', { origin: null });
  assert.equal(start.status, 302);
  const authorizeUrl = new URL(start.headers.get('Location'));
  assert.equal(authorizeUrl.origin + authorizeUrl.pathname,
    'https://account.box.com/api/oauth2/authorize');
  assert.equal(authorizeUrl.searchParams.get('response_type'), 'code');
  assert.equal(authorizeUrl.searchParams.get('client_id'), 'test-client-id');
  assert.equal(authorizeUrl.searchParams.get('redirect_uri'),
    'https://worker.example.com/auth/box/callback');
  // Box does not document PKCE for this flow: no code_challenge params.
  assert.equal(authorizeUrl.searchParams.get('code_challenge'), null);
  assert.equal(authorizeUrl.searchParams.get('code_challenge_method'), null);
  const state = authorizeUrl.searchParams.get('state');
  assert.ok(state && state.length >= 32);
  // State is stored hashed, never in plaintext.
  const stateRow = env.DB.sqlite.prepare('SELECT * FROM oauth_states').get();
  assert.equal(stateRow.state_hash, sha256Hex(state));
  assert.notEqual(stateRow.state_hash, state);

  const callback = await req(env, 'GET',
    `/auth/box/callback?code=auth-code-1&state=${encodeURIComponent(state)}`, { origin: null });
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get('Location'), `${ORIGIN}/?login=ok`);
  const setCookie = callback.headers.get('Set-Cookie');
  assert.match(setCookie, /^vc_session=[^;]+\.[0-9a-f]{64};/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=None/);
  assert.match(setCookie, /Max-Age=2592000/);
  const cookie = setCookie.split(';')[0];
  // State was consumed.
  assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS c FROM oauth_states').get().c, 0);

  const me = await req(env, 'GET', '/api/me', { cookie });
  assert.equal(me.status, 200);
  assert.equal(me.body.authenticated, true);
  assert.equal(me.body.owner.name, expectedName);
  assert.ok(me.body.csrfToken);
  return { cookie, csrf: me.body.csrfToken, owner: me.body.owner };
}

async function makeProjectWithVersion(env, auth) {
  const created = await req(env, 'POST', '/api/projects',
    { ...auth, body: { name: 'テスト案件' } });
  assert.equal(created.status, 201);
  const project = created.body.project;
  assert.equal(project.status, '進行中');
  const versionRes = await req(env, 'POST', `/api/projects/${project.id}/versions`, {
    ...auth,
    body: { name: 'v1', sourceType: 'url', url: 'https://www.youtube.com/watch?v=abc' },
  });
  assert.equal(versionRes.status, 201);
  assert.equal(versionRes.body.version.embedType, 'youtube');
  return { project, version: versionRes.body.version };
}

async function makeShareLink(env, auth, projectId, role, extra = {}) {
  const res = await req(env, 'POST', `/api/projects/${projectId}/share-links`,
    { ...auth, body: { role, ...extra } });
  assert.equal(res.status, 201);
  assert.ok(res.body.token);
  assert.equal(res.body.shareLink.role, role);
  // Only the hash is stored.
  const row = env.DB.sqlite.prepare('SELECT * FROM share_links WHERE id = ?')
    .get(res.body.shareLink.id);
  assert.equal(row.token_hash, sha256Hex(res.body.token));
  return res.body;
}

// ----------------------------------------------------------------- tests ---
test('health and CORS reflection only for allowed origins', async () => {
  const env = makeEnv();
  stubBox();
  const ok = await req(env, 'GET', '/health');
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { ok: true });
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(ok.headers.get('Access-Control-Allow-Credentials'), 'true');
  assert.equal(ok.headers.get('X-Content-Type-Options'), 'nosniff');

  const evil = await req(env, 'GET', '/health', { origin: 'https://evil.example.com' });
  assert.equal(evil.headers.get('Access-Control-Allow-Origin'), null);

  const preflight = await req(env, 'OPTIONS', '/api/projects');
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /X-CSRF-Token/);
  assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /X-Display-Name/);
});

test('OAuth callback flow: session cookie, encrypted Box tokens, disconnect revokes', async () => {
  const env = makeEnv();
  const capture = stubBox();
  const auth = await login(env);

  // Box tokens are encrypted at rest, never plaintext.
  const tokenRow = env.DB.sqlite.prepare('SELECT * FROM box_tokens').get();
  assert.ok(tokenRow);
  assert.ok(!tokenRow.access_token_enc.includes('box-access-1'));
  assert.ok(!tokenRow.refresh_token_enc.includes('box-refresh-1'));
  assert.ok(tokenRow.expires_at > Date.now());

  // Bad state -> login=error, no session.
  const bad = await req(env, 'GET', '/auth/box/callback?code=x&state=nope', { origin: null });
  assert.equal(bad.headers.get('Location'), `${ORIGIN}/?login=error`);

  // Tampered cookie HMAC -> unauthenticated.
  const tampered = auth.cookie.slice(0, -1) + (auth.cookie.endsWith('0') ? '1' : '0');
  const meBad = await req(env, 'GET', '/api/me', { cookie: tampered });
  assert.equal(meBad.status, 401);
  assert.equal(meBad.body.authenticated, false);

  // Disconnect revokes at Box and deletes tokens + sessions.
  const disc = await req(env, 'POST', '/auth/box/disconnect', { ...auth, body: {} });
  assert.equal(disc.status, 200);
  assert.equal(capture.revokeRequests.length, 1);
  assert.equal(capture.revokeRequests[0].token, 'box-refresh-1');
  assert.equal(capture.revokeRequests[0].client_id, 'test-client-id');
  assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS c FROM box_tokens').get().c, 0);
  const meAfter = await req(env, 'GET', '/api/me', { cookie: auth.cookie });
  assert.equal(meAfter.status, 401);
});

test('CSRF and Origin are enforced on cookie mutations', async () => {
  const env = makeEnv();
  stubBox();
  const auth = await login(env);

  const noCsrf = await req(env, 'POST', '/api/projects',
    { cookie: auth.cookie, body: { name: 'x' } });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.body.error, 'csrf_failed');

  const wrongCsrf = await req(env, 'POST', '/api/projects',
    { cookie: auth.cookie, csrf: 'wrong', body: { name: 'x' } });
  assert.equal(wrongCsrf.status, 403);

  const badOrigin = await req(env, 'POST', '/api/projects',
    { ...auth, origin: 'https://evil.example.com', body: { name: 'x' } });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.body.error, 'origin_not_allowed');

  const okRes = await req(env, 'POST', '/api/projects', { ...auth, body: { name: '案件A' } });
  assert.equal(okRes.status, 201);

  // Logout also requires CSRF, then clears the session.
  const logoutNoCsrf = await req(env, 'POST', '/auth/logout', { cookie: auth.cookie, body: {} });
  assert.equal(logoutNoCsrf.status, 403);
  const logout = await req(env, 'POST', '/auth/logout', { ...auth, body: {} });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('Set-Cookie'), /Max-Age=0/);
  const me = await req(env, 'GET', '/api/me', { cookie: auth.cookie });
  assert.equal(me.status, 401);
});

test('guest share-token flow: /api/share/project, numbering, roles, 確認OK guard', async () => {
  const env = makeEnv();
  stubBox();
  const auth = await login(env);
  const { project, version } = await makeProjectWithVersion(env, auth);
  const edit = await makeShareLink(env, auth, project.id, 'edit');
  const view = await makeShareLink(env, auth, project.id, 'view');

  // Share link carries only the token: resolve project from token alone.
  const shared = await req(env, 'GET', '/api/share/project',
    { token: edit.token, displayName: '外注さん' });
  assert.equal(shared.status, 200);
  assert.equal(shared.body.project.id, project.id);
  assert.deepEqual(shared.body.actor, { role: 'edit', name: '外注さん' });
  assert.equal(shared.body.project.versions[0].comments.length, 0);

  // Display name optional for reads.
  const sharedNoName = await req(env, 'GET', '/api/share/project', { token: view.token });
  assert.equal(sharedNoName.status, 200);
  assert.equal(sharedNoName.body.actor.role, 'view');

  // No token / bogus token rejected.
  assert.equal((await req(env, 'GET', '/api/share/project')).status, 401);
  assert.equal((await req(env, 'GET', '/api/share/project', { token: 'bogus' })).status, 401);

  // Guest edit comments get server-side numbers 1, 2, ...
  const c1 = await req(env, 'POST',
    `/api/projects/${project.id}/versions/${version.id}/comments`,
    { token: edit.token, displayName: '外注さん', body: { time: 12.5, pin: { x: 30, y: 40 }, text: 'ここ直して' } });
  assert.equal(c1.status, 201);
  assert.equal(c1.body.comment.number, 1);
  assert.equal(c1.body.comment.authorName, '外注さん');
  assert.equal(c1.body.comment.authorRole, 'edit');
  assert.deepEqual(c1.body.comment.pin, { x: 30, y: 40 });
  assert.equal(c1.body.comment.status, '未対応');

  const c2 = await req(env, 'POST',
    `/api/projects/${project.id}/versions/${version.id}/comments`,
    { token: edit.token, displayName: '外注さん', body: { time: 20, pin: null, text: '2つ目' } });
  assert.equal(c2.body.comment.number, 2);

  // Owner comment continues the sequence.
  const c3 = await req(env, 'POST',
    `/api/projects/${project.id}/versions/${version.id}/comments`,
    { ...auth, body: { time: 1, pin: null, text: 'オーナー指摘' } });
  assert.equal(c3.body.comment.number, 3);
  assert.equal(c3.body.comment.authorRole, 'owner');

  // Guest without display name cannot comment.
  const noName = await req(env, 'POST',
    `/api/projects/${project.id}/versions/${version.id}/comments`,
    { token: edit.token, body: { time: 1, pin: null, text: 'x' } });
  assert.equal(noName.status, 400);

  // View role is read-only.
  const viewComment = await req(env, 'POST',
    `/api/projects/${project.id}/versions/${version.id}/comments`,
    { token: view.token, displayName: '閲覧者', body: { time: 1, pin: null, text: 'x' } });
  assert.equal(viewComment.status, 403);
  const viewRead = await req(env, 'GET', `/api/projects/${project.id}`, { token: view.token });
  assert.equal(viewRead.status, 200);
  assert.equal(viewRead.body.project.versions[0].comments.length, 3);
  assert.equal(viewRead.body.project.versions[0].nextNumber, 4);

  // Guest edit: reply + status change, but cannot set 確認OK, cannot delete.
  const reply = await req(env, 'POST', `/api/comments/${c1.body.comment.id}/replies`,
    { token: edit.token, displayName: '外注さん', body: { text: '修正しました' } });
  assert.equal(reply.status, 201);
  assert.equal(reply.body.reply.authorName, '外注さん');

  const statusOk = await req(env, 'PATCH', `/api/comments/${c1.body.comment.id}`,
    { token: edit.token, displayName: '外注さん', body: { status: '修正済み' } });
  assert.equal(statusOk.status, 200);
  assert.equal(statusOk.body.comment.status, '修正済み');
  assert.equal(statusOk.body.comment.replies.length, 1);

  const confirmByGuest = await req(env, 'PATCH', `/api/comments/${c1.body.comment.id}`,
    { token: edit.token, displayName: '外注さん', body: { status: '確認OK' } });
  assert.equal(confirmByGuest.status, 403);

  const deleteByGuest = await req(env, 'DELETE', `/api/comments/${c1.body.comment.id}`,
    { token: edit.token, displayName: '外注さん' });
  assert.equal(deleteByGuest.status, 403);

  // Owner can set 確認OK and delete; numbers are not reused after deletion.
  const confirmByOwner = await req(env, 'PATCH', `/api/comments/${c1.body.comment.id}`,
    { ...auth, body: { status: '確認OK' } });
  assert.equal(confirmByOwner.status, 200);
  const del = await req(env, 'DELETE', `/api/comments/${c2.body.comment.id}`, { ...auth });
  assert.equal(del.status, 200);
  const c4 = await req(env, 'POST',
    `/api/projects/${project.id}/versions/${version.id}/comments`,
    { token: edit.token, displayName: '外注さん', body: { time: 5, pin: null, text: '4つ目' } });
  assert.equal(c4.body.comment.number, 4);

  // Guests cannot do owner-only operations.
  const guestCreate = await req(env, 'POST', '/api/projects',
    { token: edit.token, displayName: '外注さん', body: { name: 'x' } });
  assert.equal(guestCreate.status, 403);
  const guestPatchProject = await req(env, 'PATCH', `/api/projects/${project.id}`,
    { token: edit.token, displayName: '外注さん', body: { status: '完了' } });
  assert.equal(guestPatchProject.status, 403);
  const guestShareList = await req(env, 'GET', `/api/projects/${project.id}/share-links`,
    { token: edit.token, displayName: '外注さん' });
  assert.equal(guestShareList.status, 403);

  // Owner share-link list never exposes token/hash.
  const list = await req(env, 'GET', `/api/projects/${project.id}/share-links`, { ...auth });
  assert.equal(list.status, 200);
  assert.equal(list.body.shareLinks.length, 2);
  assert.ok(!JSON.stringify(list.body).includes(edit.token));
  assert.ok(!('tokenHash' in list.body.shareLinks[0]));
});

test('unauthorized access: no auth, wrong owner, revoked/expired/other-project share link', async () => {
  const env = makeEnv();
  const capture = stubBox();
  const auth = await login(env);
  const { project, version } = await makeProjectWithVersion(env, auth);
  const edit = await makeShareLink(env, auth, project.id, 'edit');

  // No auth at all.
  assert.equal((await req(env, 'GET', `/api/projects/${project.id}`)).status, 401);
  assert.equal((await req(env, 'GET', '/api/projects')).status, 401);
  assert.equal((await req(env, 'GET', '/api/me')).status, 401);

  // Second owner (different Box user) cannot read or modify the project.
  capture.user = { id: 'box-user-2', name: '別人', login: 'other@example.com' };
  const other = await login(env, '別人');
  assert.notEqual(other.owner.id, auth.owner.id);
  assert.equal((await req(env, 'GET', `/api/projects/${project.id}`, { cookie: other.cookie })).status, 403);
  assert.equal((await req(env, 'PATCH', `/api/projects/${project.id}`,
    { ...other, body: { name: '乗っ取り' } })).status, 403);
  const otherList = await req(env, 'GET', '/api/projects', { cookie: other.cookie });
  assert.equal(otherList.body.projects.length, 0);

  // Share token for a different project is rejected.
  const otherProject = await req(env, 'POST', '/api/projects',
    { ...auth, body: { name: '別案件' } });
  const cross = await req(env, 'GET', `/api/projects/${otherProject.body.project.id}`,
    { token: edit.token, displayName: '外注さん' });
  assert.equal(cross.status, 403);

  // Expired share link.
  const expiring = await makeShareLink(env, auth, project.id, 'edit', { expiresInDays: 1 });
  env.DB.sqlite.prepare('UPDATE share_links SET expires_at = ? WHERE id = ?')
    .run(Date.now() - 1000, expiring.shareLink.id);
  assert.equal((await req(env, 'GET', '/api/share/project', { token: expiring.token })).status, 401);
  assert.equal((await req(env, 'GET', `/api/projects/${project.id}`,
    { token: expiring.token })).status, 401);

  // Revoked share link.
  const revoke = await req(env, 'DELETE',
    `/api/projects/${project.id}/share-links/${edit.shareLink.id}`, { ...auth });
  assert.equal(revoke.status, 200);
  assert.equal((await req(env, 'GET', '/api/share/project', { token: edit.token })).status, 401);
  const commentAfterRevoke = await req(env, 'POST',
    `/api/projects/${project.id}/versions/${version.id}/comments`,
    { token: edit.token, displayName: '外注さん', body: { time: 1, pin: null, text: 'x' } });
  assert.equal(commentAfterRevoke.status, 401);
});

test('Box version + downscoped preview/upload token request shape', async () => {
  const env = makeEnv();
  const capture = stubBox();
  const auth = await login(env);
  const { project } = await makeProjectWithVersion(env, auth);
  const view = await makeShareLink(env, auth, project.id, 'view');

  const boxVersionRes = await req(env, 'POST', `/api/projects/${project.id}/versions/box`,
    { ...auth, body: { boxFileId: '98765' } });
  assert.equal(boxVersionRes.status, 201);
  const boxVersion = boxVersionRes.body.version;
  assert.equal(boxVersion.sourceType, 'box');
  assert.equal(boxVersion.boxFileId, '98765');
  assert.equal(boxVersion.fileName, 'movie.mp4');
  assert.equal(boxVersion.fileSize, 12345);
  assert.equal(boxVersion.name, 'movie.mp4');

  // Guest (view) can get a downscoped preview token; assert the exchange shape.
  capture.tokenRequests.length = 0;
  const preview = await req(env, 'GET',
    `/api/projects/${project.id}/versions/${boxVersion.id}/preview-token`,
    { token: view.token });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.token, 'downscoped-token');
  assert.equal(preview.body.fileId, '98765');
  assert.equal(capture.tokenRequests.length, 1);
  const exchange = capture.tokenRequests[0];
  assert.equal(exchange.grant_type, 'urn:ietf:params:oauth:grant-type:token-exchange');
  assert.equal(exchange.subject_token_type, 'urn:ietf:params:oauth:token-type:access_token');
  assert.equal(exchange.subject_token, 'box-access-1'); // owner's decrypted token
  assert.equal(exchange.scope, 'base_preview');
  assert.equal(exchange.resource, 'https://api.box.com/2.0/files/98765');

  // Embed link for guest.
  const embed = await req(env, 'GET',
    `/api/projects/${project.id}/versions/${boxVersion.id}/embed-link`,
    { token: view.token });
  assert.equal(embed.status, 200);
  assert.equal(embed.body.url, 'https://app.box.com/embed/s/xyz');

  // Upload token: creates the per-owner folder once, then downscopes base_upload.
  capture.tokenRequests.length = 0;
  const upload = await req(env, 'POST', '/api/box/upload-token', { ...auth, body: {} });
  assert.equal(upload.status, 200);
  assert.equal(upload.body.folderId, 'upload-folder-1');
  assert.equal(upload.body.token, 'downscoped-token');
  assert.equal(capture.tokenRequests[0].scope, 'base_upload');
  assert.equal(capture.tokenRequests[0].resource,
    'https://api.box.com/2.0/folders/upload-folder-1');
  const ownerRow = env.DB.sqlite.prepare('SELECT * FROM owners WHERE id = ?').get(auth.owner.id);
  assert.equal(ownerRow.box_upload_folder_id, 'upload-folder-1');

  // Folder picker + search are owner-only and mark videos.
  const items = await req(env, 'GET', '/api/box/folders/0/items', { cookie: auth.cookie });
  assert.equal(items.status, 200);
  assert.deepEqual(items.body.entries.map((e) => e.isVideo), [true, false, false]);
  const guestItems = await req(env, 'GET', '/api/box/folders/0/items', { token: view.token });
  assert.equal(guestItems.status, 403);
  const search = await req(env, 'GET', '/api/box/search?q=movie', { cookie: auth.cookie });
  assert.equal(search.status, 200);
  assert.equal(search.body.entries[0].isVideo, true);
});

test('changes polling rev increments on mutation', async () => {
  const env = makeEnv();
  stubBox();
  const auth = await login(env);
  const { project, version } = await makeProjectWithVersion(env, auth);
  const edit = await makeShareLink(env, auth, project.id, 'edit');

  const current = await req(env, 'GET', `/api/projects/${project.id}`, { token: edit.token });
  const rev = current.body.project.rev;
  const unchanged = await req(env, 'GET',
    `/api/projects/${project.id}/changes?since=${rev}`, { token: edit.token });
  assert.equal(unchanged.status, 200);
  assert.deepEqual(unchanged.body, { rev, unchanged: true });

  await req(env, 'POST', `/api/projects/${project.id}/versions/${version.id}/comments`,
    { token: edit.token, displayName: '外注さん', body: { time: 3, pin: null, text: '新規' } });

  const changed = await req(env, 'GET',
    `/api/projects/${project.id}/changes?since=${rev}`, { token: edit.token });
  assert.equal(changed.body.unchanged, false);
  assert.equal(changed.body.rev, rev + 1);
  assert.equal(changed.body.project.rev, rev + 1);
  assert.equal(changed.body.project.versions[0].comments.length, 1);

  const badSince = await req(env, 'GET',
    `/api/projects/${project.id}/changes?since=abc`, { token: edit.token });
  assert.equal(badSince.status, 400);
});

test('validation and expired Box token refresh rotation', async () => {
  const env = makeEnv();
  const capture = stubBox();
  const auth = await login(env);
  const { project, version } = await makeProjectWithVersion(env, auth);

  const badStatus = await req(env, 'PATCH', `/api/projects/${project.id}`,
    { ...auth, body: { status: '存在しない' } });
  assert.equal(badStatus.status, 400);
  const badUrl = await req(env, 'POST', `/api/projects/${project.id}/versions`,
    { ...auth, body: { name: 'x', sourceType: 'url', url: 'javascript:alert(1)' } });
  assert.equal(badUrl.status, 400);
  const badPin = await req(env, 'POST',
    `/api/projects/${project.id}/versions/${version.id}/comments`,
    { ...auth, body: { time: 1, pin: { x: 101, y: 0 }, text: 'x' } });
  assert.equal(badPin.status, 400);
  const longText = await req(env, 'POST',
    `/api/projects/${project.id}/versions/${version.id}/comments`,
    { ...auth, body: { time: 1, pin: null, text: 'あ'.repeat(2001) } });
  assert.equal(longText.status, 400);

  // Force token expiry: next Box call refreshes (single-use rotation stored).
  env.DB.sqlite.prepare('UPDATE box_tokens SET expires_at = ?').run(Date.now() - 1000);
  capture.tokenRequests.length = 0;
  const items = await req(env, 'GET', '/api/box/folders/0/items', { cookie: auth.cookie });
  assert.equal(items.status, 200);
  const refreshReq = capture.tokenRequests.find((r) => r.grant_type === 'refresh_token');
  assert.ok(refreshReq);
  assert.equal(refreshReq.refresh_token, 'box-refresh-1');
  const tokenRow = env.DB.sqlite.prepare('SELECT * FROM box_tokens').get();
  assert.ok(!tokenRow.access_token_enc.includes('box-access-2'));
  assert.ok(tokenRow.expires_at > Date.now());
  const lastApi = capture.apiRequests[capture.apiRequests.length - 1];
  assert.equal(lastApi.auth, 'Bearer box-access-2');
});

test('upload folder 409 conflict, refresh failure, auth-start rate limit', async () => {
  const env = makeEnv();
  const capture = stubBox();
  capture.folderConflict = true;
  const auth = await login(env);
  const upload = await req(env, 'POST', '/api/box/upload-token', { ...auth, body: {} });
  assert.equal(upload.status, 200);
  assert.equal(upload.body.folderId, 'existing-folder-9');

  // Refresh failure clears tokens and demands re-auth.
  env.DB.sqlite.prepare('UPDATE box_tokens SET expires_at = ?').run(Date.now() - 1000);
  capture.failRefresh = true;
  const items = await req(env, 'GET', '/api/box/folders/0/items', { cookie: auth.cookie });
  assert.equal(items.status, 401);
  assert.equal(items.body.error, 'box_reauth_required');
  assert.equal(env.DB.sqlite.prepare('SELECT COUNT(*) AS c FROM box_tokens').get().c, 0);

  // Auth start: 20/min/IP allowed, 21st is 429 with Retry-After.
  const env2 = makeEnv();
  stubBox();
  let last;
  for (let i = 0; i < 21; i++) {
    last = await req(env2, 'GET', '/auth/box/start', { origin: null });
  }
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get('Retry-After')) >= 1);
});
