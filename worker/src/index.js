// Collaborative video review tool -- Cloudflare Worker backend.
// Plain JS ES module, no npm dependencies. Bindings/vars (see wrangler.toml):
//   DB (D1), BOX_CLIENT_ID, BOX_CLIENT_SECRET (secret),
//   SESSION_SECRET (secret), TOKEN_ENCRYPTION_KEY (secret, base64 32 bytes),
//   APP_ORIGIN (comma-separated exact frontend origins allowed by CORS).
//
// Auth model:
//   Owner  = Box OAuth login -> HttpOnly session cookie + CSRF token.
//   Guest  = share-link bearer token (only its sha256 hash is stored)
//            + X-Display-Name header. Roles: edit / view.
// Box access/refresh tokens are stored AES-GCM encrypted; the browser only
// ever receives short-lived downscoped tokens (base_preview / base_upload).

const PROJECT_STATUSES = ['進行中', '確認中', '承認済み', '完了'];
const COMMENT_STATUSES = ['未対応', '対応中', '修正済み', '確認OK'];
const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'webm', 'm4v', 'avi', 'mkv']);
const SESSION_MAX_AGE_SEC = 2592000; // 30 days
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 32768;
const BOX_API = 'https://api.box.com/2.0';
const BOX_TOKEN_URL = 'https://api.box.com/oauth2/token';
const BOX_REVOKE_URL = 'https://api.box.com/oauth2/revoke';
const BOX_AUTHORIZE_URL = 'https://account.box.com/api/oauth2/authorize';

// ---------------------------------------------------------------- errors ---
class ApiError extends Error {
  constructor(status, code, message, headers) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.headers = headers || {};
  }
}
const badRequest = (code, msg) => new ApiError(400, code, msg);
const unauthorized = (code, msg) => new ApiError(401, code || 'unauthorized', msg || '認証が必要です');
const forbidden = (code, msg) => new ApiError(403, code || 'forbidden', msg || '権限がありません');
const notFound = (code, msg) => new ApiError(404, code || 'not_found', msg || '見つかりません');

// ------------------------------------------------------------ byte utils ---
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64Url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function base64ToBytes(str) {
  const norm = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function randomToken(byteLen = 32) {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(byteLen)));
}
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return bytesToHex(new Uint8Array(digest));
}
async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(text));
  return bytesToHex(new Uint8Array(sig));
}
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ------------------------------------------------- Box token encryption ----
async function encryptionKey(env) {
  const raw = base64ToBytes(env.TOKEN_ENCRYPTION_KEY || '');
  if (raw.length !== 32) {
    throw new ApiError(500, 'server_misconfigured', 'TOKEN_ENCRYPTION_KEY must be base64 32 bytes');
  }
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
async function encryptText(env, plaintext) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, await encryptionKey(env), encoder.encode(plaintext)));
  const combined = new Uint8Array(iv.length + cipher.length);
  combined.set(iv, 0);
  combined.set(cipher, iv.length);
  return bytesToBase64Url(combined); // iv prepended, base64url
}
async function decryptText(env, stored) {
  const combined = base64ToBytes(stored);
  const iv = combined.slice(0, 12);
  const cipher = combined.slice(12);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv }, await encryptionKey(env), cipher);
  return decoder.decode(plain);
}

// ------------------------------------------------------------- D1 helpers --
const first = (env, sql, ...params) => env.DB.prepare(sql).bind(...params).first();
const all = async (env, sql, ...params) =>
  (await env.DB.prepare(sql).bind(...params).all()).results || [];
const run = (env, sql, ...params) => env.DB.prepare(sql).bind(...params).run();
const changesOf = (result) => result?.meta?.changes ?? result?.changes ?? 0;

async function touchProject(env, projectId) {
  await run(env,
    'UPDATE projects SET rev = rev + 1, updated_at = ? WHERE id = ?', Date.now(), projectId);
}

// --------------------------------------------------------- origin / CORS ---
function allowedOrigins(env) {
  return String(env.APP_ORIGIN || '')
    .split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
}
function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'",
    'Cache-Control': 'no-store',
  };
  if (origin && allowedOrigins(env).includes(origin.replace(/\/+$/, ''))) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Access-Control-Allow-Headers'] =
      'Content-Type, Authorization, X-CSRF-Token, X-Display-Name';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, PATCH, DELETE, OPTIONS';
    headers['Access-Control-Expose-Headers'] = 'Retry-After';
    headers['Vary'] = 'Origin';
  }
  return headers;
}
function jsonResponse(request, env, status, body, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(request, env),
      ...(extraHeaders || {}),
    },
  });
}
function redirectResponse(request, env, location, extraHeaders) {
  return new Response(null, {
    status: 302,
    headers: { Location: location, ...corsHeaders(request, env), ...(extraHeaders || {}) },
  });
}
function checkOriginForMutation(request, env) {
  const origin = request.headers.get('Origin');
  if (origin && !allowedOrigins(env).includes(origin.replace(/\/+$/, ''))) {
    throw forbidden('origin_not_allowed', '許可されていないオリジンです');
  }
}

// ------------------------------------------------------------ body input ---
async function readJsonBody(request) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BODY_BYTES) throw new ApiError(413, 'body_too_large', 'リクエストが大きすぎます');
  const text = await request.text();
  if (encoder.encode(text).length > MAX_BODY_BYTES) {
    throw new ApiError(413, 'body_too_large', 'リクエストが大きすぎます');
  }
  if (!text.trim()) return {};
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw badRequest('invalid_json', 'JSONが不正です'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw badRequest('invalid_json', 'JSONオブジェクトが必要です');
  }
  return parsed;
}
function reqString(value, field, maxLen) {
  if (typeof value !== 'string' || !value.trim()) {
    throw badRequest('validation_error', `${field} は必須です`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) throw badRequest('validation_error', `${field} が長すぎます`);
  return trimmed;
}
function optString(value, field, maxLen) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw badRequest('validation_error', `${field} が不正です`);
  const trimmed = value.trim();
  if (trimmed.length > maxLen) throw badRequest('validation_error', `${field} が長すぎます`);
  return trimmed || null;
}

// ------------------------------------------------------------ rate limit ---
function clientIp(request) {
  const cf = request.headers.get('CF-Connecting-IP');
  if (cf) return cf;
  const xff = request.headers.get('X-Forwarded-For');
  if (xff) return xff.split(',')[0].trim();
  return 'unknown';
}
async function rateLimit(env, bucket, limit) {
  const windowStart = Math.floor(Date.now() / 60000);
  const key = `${bucket}:${windowStart}`;
  const row = await first(env,
    `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(key) DO UPDATE SET count = count + 1
     RETURNING count`,
    key, windowStart);
  // Opportunistic cleanup of old windows (keeps the table small).
  await run(env, 'DELETE FROM rate_limits WHERE window_start < ?', windowStart - 1)
    .catch(() => {});
  if (row && row.count > limit) {
    const retryAfter = Math.max(1, 60 - Math.floor((Date.now() % 60000) / 1000));
    throw new ApiError(429, 'rate_limited', 'リクエストが多すぎます。少し待ってください',
      { 'Retry-After': String(retryAfter) });
  }
}

// --------------------------------------------------------------- sessions --
function parseCookies(request) {
  const out = {};
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}
async function sessionCookieValue(env, sessionId) {
  return `${sessionId}.${await hmacHex(env.SESSION_SECRET || '', sessionId)}`;
}
function setCookieHeader(value, maxAge) {
  return `vc_session=${value}; HttpOnly; Secure; SameSite=None; Path=/; Max-Age=${maxAge}`;
}
// Returns { owner, session } or null. Verifies HMAC, DB row and expiry.
async function getSessionActor(request, env) {
  const raw = parseCookies(request).vc_session;
  if (!raw) return null;
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return null;
  const sessionId = raw.slice(0, dot);
  const mac = raw.slice(dot + 1);
  const expected = await hmacHex(env.SESSION_SECRET || '', sessionId);
  if (!timingSafeEqual(mac, expected)) return null;
  const session = await first(env, 'SELECT * FROM sessions WHERE id_hash = ?',
    await sha256Hex(sessionId));
  if (!session) return null;
  if (session.expires_at <= Date.now()) {
    await run(env, 'DELETE FROM sessions WHERE id_hash = ?', session.id_hash).catch(() => {});
    return null;
  }
  const owner = await first(env, 'SELECT * FROM owners WHERE id = ?', session.owner_id);
  if (!owner) return null;
  return { owner, session };
}
function requireCsrf(request, sessionActor) {
  const token = request.headers.get('X-CSRF-Token') || '';
  if (!timingSafeEqual(token, sessionActor.session.csrf_token)) {
    throw forbidden('csrf_failed', 'CSRFトークンが不正です');
  }
}

// ------------------------------------------------------------ guest actor --
function displayNameOf(request) {
  const raw = request.headers.get('X-Display-Name');
  if (!raw) return null;
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch { /* keep raw */ }
  const name = decoded.trim();
  return name || null;
}
function bearerToken(request) {
  const auth = request.headers.get('Authorization') || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}
// Resolves a share token to its link row, enforcing revoked/expired.
// Throws 401 for an unknown/revoked/expired token.
async function resolveShareLink(request, env) {
  const token = bearerToken(request);
  if (!token) return null;
  const link = await first(env, 'SELECT * FROM share_links WHERE token_hash = ?',
    await sha256Hex(token));
  if (!link || link.revoked_at || (link.expires_at && link.expires_at <= Date.now())) {
    throw unauthorized('invalid_share_token', '共有リンクが無効です');
  }
  return link;
}

// Actor for a project: { role: 'owner'|'edit'|'view', name, ownerId, viaCookie }
// Bearer token takes precedence over the cookie (guest link opened while
// logged in still acts as the guest). Mutations via cookie require CSRF.
async function resolveProjectActor(request, env, project, { mutation = false } = {}) {
  if (bearerToken(request)) {
    const link = await resolveShareLink(request, env);
    if (link.project_id !== project.id) {
      throw forbidden('forbidden', 'このプロジェクトへのアクセス権がありません');
    }
    if (!mutation) {
      await rateLimit(env, `share-read:${clientIp(request)}:${project.id}`, 120);
    }
    return {
      role: link.role,
      name: displayNameOf(request) || 'ゲスト',
      displayName: displayNameOf(request),
      ownerId: project.owner_id,
      viaCookie: false,
    };
  }
  const sessionActor = await getSessionActor(request, env);
  if (!sessionActor) throw unauthorized();
  if (sessionActor.owner.id !== project.owner_id) {
    throw forbidden('forbidden', 'このプロジェクトへのアクセス権がありません');
  }
  if (mutation) {
    checkOriginForMutation(request, env);
    requireCsrf(request, sessionActor);
  }
  return {
    role: 'owner',
    name: sessionActor.owner.name || 'オーナー',
    displayName: sessionActor.owner.name || 'オーナー',
    ownerId: sessionActor.owner.id,
    viaCookie: true,
    sessionActor,
  };
}
// Owner-only actor (no project context yet, e.g. list/create/Box picker).
async function resolveOwnerActor(request, env, { mutation = false } = {}) {
  if (bearerToken(request)) {
    // A guest token is never an owner, even if it is a valid share link.
    await resolveShareLink(request, env);
    throw forbidden('owner_only', 'オーナーのみ実行できます');
  }
  const sessionActor = await getSessionActor(request, env);
  if (!sessionActor) throw unauthorized();
  if (mutation) {
    checkOriginForMutation(request, env);
    requireCsrf(request, sessionActor);
  }
  return {
    role: 'owner',
    name: sessionActor.owner.name || 'オーナー',
    ownerId: sessionActor.owner.id,
    viaCookie: true,
    sessionActor,
  };
}
function requireOwner(actor) {
  if (actor.role !== 'owner') throw forbidden('owner_only', 'オーナーのみ実行できます');
}
function requireCanComment(actor) {
  if (actor.role === 'view') throw forbidden('view_only', '閲覧用リンクでは投稿できません');
  if (actor.role === 'edit') {
    if (!actor.displayName) throw badRequest('display_name_required', '表示名が必要です');
    if (actor.displayName.length > 40) {
      throw badRequest('validation_error', '表示名は40文字以内です');
    }
  }
}

// ----------------------------------------------------------- shapes --------
function commentShape(row, replies) {
  return {
    id: row.id,
    number: row.number,
    time: row.time_sec,
    pin: row.pin_x === null || row.pin_x === undefined
      ? null : { x: row.pin_x, y: row.pin_y },
    text: row.text,
    status: row.status,
    authorName: row.author_name,
    authorRole: row.author_role,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    replies: replies || [],
  };
}
const replyShape = (row) => ({
  id: row.id, text: row.text, authorName: row.author_name,
  authorRole: row.author_role, createdAt: row.created_at,
});

async function loadProjectShape(env, projectRow) {
  const versions = await all(env,
    'SELECT * FROM versions WHERE project_id = ? ORDER BY created_at ASC, id ASC',
    projectRow.id);
  const comments = await all(env,
    `SELECT c.* FROM comments c JOIN versions v ON v.id = c.version_id
     WHERE v.project_id = ? ORDER BY c.number ASC`, projectRow.id);
  const replies = await all(env,
    `SELECT r.* FROM replies r
     JOIN comments c ON c.id = r.comment_id
     JOIN versions v ON v.id = c.version_id
     WHERE v.project_id = ? ORDER BY r.created_at ASC, r.id ASC`, projectRow.id);
  const repliesByComment = new Map();
  for (const r of replies) {
    if (!repliesByComment.has(r.comment_id)) repliesByComment.set(r.comment_id, []);
    repliesByComment.get(r.comment_id).push(replyShape(r));
  }
  const commentsByVersion = new Map();
  for (const c of comments) {
    if (!commentsByVersion.has(c.version_id)) commentsByVersion.set(c.version_id, []);
    commentsByVersion.get(c.version_id)
      .push(commentShape(c, repliesByComment.get(c.id) || []));
  }
  return {
    id: projectRow.id,
    name: projectRow.name,
    status: projectRow.status,
    rev: projectRow.rev,
    createdAt: projectRow.created_at,
    updatedAt: projectRow.updated_at,
    versions: versions.map((v) => ({
      id: v.id,
      name: v.name,
      sourceType: v.source_type,
      url: v.url ?? null,
      embedType: v.embed_type ?? null,
      boxFileId: v.box_file_id ?? null,
      fileName: v.file_name ?? null,
      fileSize: v.file_size ?? null,
      nextNumber: v.next_number,
      createdAt: v.created_at,
      comments: commentsByVersion.get(v.id) || [],
    })),
  };
}
async function getProjectRow(env, projectId) {
  const row = await first(env, 'SELECT * FROM projects WHERE id = ?', projectId);
  if (!row) throw notFound('project_not_found', 'プロジェクトが見つかりません');
  return row;
}

// ------------------------------------------------------- Box token mgmt ----
// In-isolate mutex per owner: Box refresh tokens are single-use (rotating),
// so concurrent refreshes would invalidate each other.
const refreshLocks = new Map();

async function storeBoxTokens(env, ownerId, accessToken, refreshToken, expiresInSec) {
  const now = Date.now();
  const expiresAt = now + (Number(expiresInSec) || 3600) * 1000;
  await run(env,
    `INSERT INTO box_tokens (owner_id, access_token_enc, refresh_token_enc, expires_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(owner_id) DO UPDATE SET
       access_token_enc = excluded.access_token_enc,
       refresh_token_enc = excluded.refresh_token_enc,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at`,
    ownerId,
    await encryptText(env, accessToken),
    await encryptText(env, refreshToken),
    expiresAt, now);
}

async function boxTokenRequest(env, formFields) {
  const res = await globalThis.fetch(BOX_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(formFields).toString(),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

async function refreshBoxToken(env, ownerId, storedRefreshToken) {
  const { ok, data } = await boxTokenRequest(env, {
    grant_type: 'refresh_token',
    refresh_token: storedRefreshToken,
    client_id: env.BOX_CLIENT_ID || '',
    client_secret: env.BOX_CLIENT_SECRET || '',
  });
  if (!ok || !data.access_token) {
    await run(env, 'DELETE FROM box_tokens WHERE owner_id = ?', ownerId).catch(() => {});
    throw unauthorized('box_reauth_required', 'Boxへの再ログインが必要です');
  }
  await storeBoxTokens(env, ownerId, data.access_token,
    data.refresh_token || storedRefreshToken, data.expires_in);
  return data.access_token;
}

async function getValidAccessToken(env, ownerId) {
  // Serialize per owner within this isolate.
  while (refreshLocks.has(ownerId)) {
    try { await refreshLocks.get(ownerId); } catch { /* re-check below */ }
  }
  let release;
  const lock = new Promise((resolve) => { release = resolve; });
  refreshLocks.set(ownerId, lock);
  try {
    const row = await first(env, 'SELECT * FROM box_tokens WHERE owner_id = ?', ownerId);
    if (!row) throw unauthorized('box_reauth_required', 'Boxへの再ログインが必要です');
    if (row.expires_at > Date.now() + 60000) {
      return await decryptText(env, row.access_token_enc);
    }
    const refreshToken = await decryptText(env, row.refresh_token_enc);
    return await refreshBoxToken(env, ownerId, refreshToken);
  } finally {
    refreshLocks.delete(ownerId);
    release();
  }
}

// Authenticated Box API call with the owner's token. Throws ApiError with
// .boxStatus/.boxData attached so callers can special-case e.g. 409.
async function boxApi(env, ownerId, url, options = {}) {
  const accessToken = await getValidAccessToken(env, ownerId);
  const res = await globalThis.fetch(url, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = res.status === 404
      ? notFound('box_not_found', 'Box上のファイル/フォルダが見つかりません')
      : new ApiError(502, 'box_api_error', `Box APIエラー (${res.status})`);
    err.boxStatus = res.status;
    err.boxData = data;
    throw err;
  }
  return data;
}

// Downscoped token (Box token exchange): browser gets only this narrow,
// short-lived token -- never the owner's full access token.
async function downscopeToken(env, ownerId, scope, resource) {
  const subjectToken = await getValidAccessToken(env, ownerId);
  const { ok, status, data } = await boxTokenRequest(env, {
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token: subjectToken,
    subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    scope,
    resource,
  });
  if (!ok || !data.access_token) {
    throw new ApiError(502, 'box_downscope_failed', `Boxトークン発行に失敗しました (${status})`);
  }
  return { token: data.access_token, expiresIn: data.expires_in ?? null };
}

function boxEntryShape(entry) {
  const extension = entry.extension ? String(entry.extension).toLowerCase() : null;
  return {
    type: entry.type,
    id: String(entry.id),
    name: entry.name,
    size: entry.size ?? null,
    modifiedAt: entry.modified_at ?? null,
    extension,
    isVideo: entry.type === 'file' && !!extension && VIDEO_EXTENSIONS.has(extension),
  };
}
const BOX_ENTRY_FIELDS = 'type,id,name,size,modified_at,extension';

function detectEmbedType(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return 'link'; }
  const host = parsed.hostname.toLowerCase();
  if (host === 'youtu.be' || host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) return 'youtube';
  if (host.endsWith('vimeo.com')) return 'vimeo';
  if (host === 'drive.google.com' || host === 'docs.google.com') return 'drive';
  if (host === 'box.com' || host.endsWith('.box.com')) return 'box';
  const ext = parsed.pathname.split('.').pop()?.toLowerCase();
  if (ext && VIDEO_EXTENSIONS.has(ext)) return 'video';
  return 'link';
}

// ------------------------------------------------------------- auth routes -
async function handleBoxStart(request, env, url) {
  await rateLimit(env, `auth-start:${clientIp(request)}`, 20);
  const state = randomToken(32);
  const now = Date.now();
  await run(env, 'DELETE FROM oauth_states WHERE expires_at <= ?', now).catch(() => {});
  await run(env,
    'INSERT INTO oauth_states (state_hash, created_at, expires_at) VALUES (?, ?, ?)',
    await sha256Hex(state), now, now + OAUTH_STATE_TTL_MS);
  // NOTE: Box's documented authorize parameters do not include PKCE
  // (code_challenge / code_challenge_method), so none are sent. CSRF is
  // covered by the single-use, hashed, 10-minute `state` value above.
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: env.BOX_CLIENT_ID || '',
    redirect_uri: `${url.origin}/auth/box/callback`,
    state,
  });
  return redirectResponse(request, env, `${BOX_AUTHORIZE_URL}?${params.toString()}`);
}

async function handleBoxCallback(request, env, url) {
  const appOrigin = allowedOrigins(env)[0] || 'http://localhost:8000';
  const fail = () => redirectResponse(request, env, `${appOrigin}/?login=error`);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state) return fail();
  const stateHash = await sha256Hex(state);
  const stateRow = await first(env, 'SELECT * FROM oauth_states WHERE state_hash = ?', stateHash);
  await run(env, 'DELETE FROM oauth_states WHERE state_hash = ?', stateHash).catch(() => {});
  if (!stateRow || stateRow.expires_at <= Date.now()) return fail();

  const { ok, data: tokenData } = await boxTokenRequest(env, {
    grant_type: 'authorization_code',
    code,
    client_id: env.BOX_CLIENT_ID || '',
    client_secret: env.BOX_CLIENT_SECRET || '',
    redirect_uri: `${url.origin}/auth/box/callback`,
  });
  if (!ok || !tokenData.access_token || !tokenData.refresh_token) return fail();

  const meRes = await globalThis.fetch(`${BOX_API}/users/me?fields=id,name,login`, {
    headers: { Authorization: `Bearer ${tokenData.access_token}`, Accept: 'application/json' },
  });
  const me = await meRes.json().catch(() => ({}));
  if (!meRes.ok || !me.id) return fail();

  const now = Date.now();
  let owner = await first(env, 'SELECT * FROM owners WHERE box_user_id = ?', String(me.id));
  if (owner) {
    await run(env, 'UPDATE owners SET name = ?, login = ?, updated_at = ? WHERE id = ?',
      me.name || '', me.login || '', now, owner.id);
    owner = { ...owner, name: me.name || '', login: me.login || '' };
  } else {
    owner = { id: crypto.randomUUID(), box_user_id: String(me.id) };
    await run(env,
      `INSERT INTO owners (id, box_user_id, name, login, box_upload_folder_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?)`,
      owner.id, owner.box_user_id, me.name || '', me.login || '', now, now);
  }
  await storeBoxTokens(env, owner.id, tokenData.access_token,
    tokenData.refresh_token, tokenData.expires_in);

  const sessionId = randomToken(32);
  const csrfToken = randomToken(32);
  await run(env,
    'INSERT INTO sessions (id_hash, owner_id, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    await sha256Hex(sessionId), owner.id, csrfToken, now, now + SESSION_MAX_AGE_SEC * 1000);
  const cookie = setCookieHeader(await sessionCookieValue(env, sessionId), SESSION_MAX_AGE_SEC);
  return redirectResponse(request, env, `${appOrigin}/?login=ok`, { 'Set-Cookie': cookie });
}

async function handleLogout(request, env) {
  checkOriginForMutation(request, env);
  const sessionActor = await getSessionActor(request, env);
  if (!sessionActor) throw unauthorized();
  requireCsrf(request, sessionActor);
  await run(env, 'DELETE FROM sessions WHERE id_hash = ?', sessionActor.session.id_hash);
  return jsonResponse(request, env, 200, { ok: true },
    { 'Set-Cookie': setCookieHeader('', 0) });
}

async function handleBoxDisconnect(request, env) {
  checkOriginForMutation(request, env);
  const sessionActor = await getSessionActor(request, env);
  if (!sessionActor) throw unauthorized();
  requireCsrf(request, sessionActor);
  const ownerId = sessionActor.owner.id;
  const tokenRow = await first(env, 'SELECT * FROM box_tokens WHERE owner_id = ?', ownerId);
  if (tokenRow) {
    // Best-effort revoke at Box; local deletion happens regardless.
    try {
      const tokenToRevoke = await decryptText(env, tokenRow.refresh_token_enc)
        .catch(() => decryptText(env, tokenRow.access_token_enc));
      await globalThis.fetch(BOX_REVOKE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: env.BOX_CLIENT_ID || '',
          client_secret: env.BOX_CLIENT_SECRET || '',
          token: tokenToRevoke,
        }).toString(),
      });
    } catch { /* ignore: tokens are deleted locally below */ }
  }
  await run(env, 'DELETE FROM box_tokens WHERE owner_id = ?', ownerId);
  await run(env, 'DELETE FROM sessions WHERE owner_id = ?', ownerId);
  return jsonResponse(request, env, 200, { ok: true },
    { 'Set-Cookie': setCookieHeader('', 0) });
}

async function handleMe(request, env) {
  const sessionActor = await getSessionActor(request, env);
  if (!sessionActor) {
    return jsonResponse(request, env, 401, { authenticated: false });
  }
  return jsonResponse(request, env, 200, {
    authenticated: true,
    owner: { id: sessionActor.owner.id, name: sessionActor.owner.name },
    csrfToken: sessionActor.session.csrf_token,
  });
}

// ---------------------------------------------------------- project routes -
async function handleListProjects(request, env) {
  const actor = await resolveOwnerActor(request, env);
  const rows = await all(env,
    'SELECT * FROM projects WHERE owner_id = ? ORDER BY updated_at DESC, created_at DESC',
    actor.ownerId);
  const projects = [];
  for (const row of rows) projects.push(await loadProjectShape(env, row));
  return jsonResponse(request, env, 200, { projects });
}

async function handleCreateProject(request, env) {
  const actor = await resolveOwnerActor(request, env, { mutation: true });
  const body = await readJsonBody(request);
  const name = reqString(body.name, 'name', 120);
  const now = Date.now();
  const id = crypto.randomUUID();
  await run(env,
    `INSERT INTO projects (id, owner_id, name, status, rev, created_at, updated_at)
     VALUES (?, ?, ?, '進行中', 1, ?, ?)`,
    id, actor.ownerId, name, now, now);
  const project = await loadProjectShape(env, await getProjectRow(env, id));
  return jsonResponse(request, env, 201, { project });
}

async function handleGetProject(request, env, projectId) {
  const row = await getProjectRow(env, projectId);
  const actor = await resolveProjectActor(request, env, row);
  const project = await loadProjectShape(env, row);
  return jsonResponse(request, env, 200,
    { project, actor: { role: actor.role, name: actor.name } });
}

// Guest entry point: the share link carries only the token, not a project id.
async function handleShareProject(request, env) {
  if (!bearerToken(request)) throw unauthorized('invalid_share_token', '共有リンクが無効です');
  const link = await resolveShareLink(request, env);
  await rateLimit(env, `share-read:${clientIp(request)}:${link.project_id}`, 120);
  const row = await getProjectRow(env, link.project_id);
  const project = await loadProjectShape(env, row);
  return jsonResponse(request, env, 200, {
    project,
    actor: { role: link.role, name: displayNameOf(request) || 'ゲスト' },
  });
}

async function handlePatchProject(request, env, projectId) {
  const row = await getProjectRow(env, projectId);
  const actor = await resolveProjectActor(request, env, row, { mutation: true });
  requireOwner(actor);
  const body = await readJsonBody(request);
  const sets = [];
  const params = [];
  if (body.name !== undefined) {
    sets.push('name = ?');
    params.push(reqString(body.name, 'name', 120));
  }
  if (body.status !== undefined) {
    if (!PROJECT_STATUSES.includes(body.status)) {
      throw badRequest('validation_error', 'status が不正です');
    }
    sets.push('status = ?');
    params.push(body.status);
  }
  if (!sets.length) throw badRequest('validation_error', '更新内容がありません');
  sets.push('rev = rev + 1', 'updated_at = ?');
  params.push(Date.now(), projectId);
  await run(env, `UPDATE projects SET ${sets.join(', ')} WHERE id = ?`, ...params);
  const project = await loadProjectShape(env, await getProjectRow(env, projectId));
  return jsonResponse(request, env, 200, { project });
}

async function handleDeleteProject(request, env, projectId) {
  const row = await getProjectRow(env, projectId);
  const actor = await resolveProjectActor(request, env, row, { mutation: true });
  requireOwner(actor);
  await run(env, 'DELETE FROM projects WHERE id = ?', projectId);
  return jsonResponse(request, env, 200, { ok: true });
}

async function handleChanges(request, env, projectId, url) {
  const row = await getProjectRow(env, projectId);
  await resolveProjectActor(request, env, row); // owner or guest, rate-limited for guests
  const sinceRaw = url.searchParams.get('since');
  const since = sinceRaw === null ? NaN : Number(sinceRaw);
  if (!Number.isFinite(since) || since < 0) {
    throw badRequest('validation_error', 'since が不正です');
  }
  if (since >= row.rev) {
    return jsonResponse(request, env, 200, { rev: row.rev, unchanged: true });
  }
  const project = await loadProjectShape(env, row);
  return jsonResponse(request, env, 200, { rev: row.rev, unchanged: false, project });
}

// ---------------------------------------------------------- version routes -
async function insertVersion(env, projectId, fields) {
  const id = crypto.randomUUID();
  const now = Date.now();
  await run(env,
    `INSERT INTO versions
       (id, project_id, name, source_type, url, embed_type, box_file_id, file_name, file_size, next_number, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    id, projectId, fields.name, fields.sourceType, fields.url ?? null,
    fields.embedType ?? null, fields.boxFileId ?? null, fields.fileName ?? null,
    fields.fileSize ?? null, now);
  await touchProject(env, projectId);
  return {
    id, name: fields.name, sourceType: fields.sourceType,
    url: fields.url ?? null, embedType: fields.embedType ?? null,
    boxFileId: fields.boxFileId ?? null, fileName: fields.fileName ?? null,
    fileSize: fields.fileSize ?? null, nextNumber: 1, createdAt: now, comments: [],
  };
}

async function handleCreateUrlVersion(request, env, projectId) {
  const row = await getProjectRow(env, projectId);
  const actor = await resolveProjectActor(request, env, row, { mutation: true });
  requireOwner(actor);
  const body = await readJsonBody(request);
  if (body.sourceType !== undefined && body.sourceType !== 'url') {
    throw badRequest('validation_error', 'sourceType が不正です');
  }
  const name = reqString(body.name, 'name', 120);
  const url = reqString(body.url, 'url', 2048);
  let parsed;
  try { parsed = new URL(url); } catch { throw badRequest('validation_error', 'url が不正です'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('validation_error', 'url は http(s) のみです');
  }
  const version = await insertVersion(env, projectId,
    { name, sourceType: 'url', url, embedType: detectEmbedType(url) });
  return jsonResponse(request, env, 201, { version });
}

async function handleCreateBoxVersion(request, env, projectId) {
  const row = await getProjectRow(env, projectId);
  const actor = await resolveProjectActor(request, env, row, { mutation: true });
  requireOwner(actor);
  const body = await readJsonBody(request);
  const boxFileId = reqString(
    body.boxFileId === undefined ? '' : String(body.boxFileId), 'boxFileId', 64);
  const name = optString(body.name, 'name', 120);
  const file = await boxApi(env, actor.ownerId,
    `${BOX_API}/files/${encodeURIComponent(boxFileId)}?fields=name,size,extension`);
  const version = await insertVersion(env, projectId, {
    name: name || file.name || 'Box動画',
    sourceType: 'box',
    url: null,
    embedType: 'box',
    boxFileId: String(file.id ?? boxFileId),
    fileName: file.name ?? null,
    fileSize: file.size ?? null,
  });
  return jsonResponse(request, env, 201, { version });
}

// -------------------------------------------------------- share-link routes
async function handleCreateShareLink(request, env, projectId) {
  const row = await getProjectRow(env, projectId);
  const actor = await resolveProjectActor(request, env, row, { mutation: true });
  requireOwner(actor);
  const body = await readJsonBody(request);
  if (body.role !== 'edit' && body.role !== 'view') {
    throw badRequest('validation_error', 'role は edit / view のいずれかです');
  }
  let expiresAt = null;
  if (body.expiresInDays !== undefined && body.expiresInDays !== null) {
    const days = Number(body.expiresInDays);
    if (!Number.isFinite(days) || days <= 0 || days > 3650) {
      throw badRequest('validation_error', 'expiresInDays が不正です');
    }
    expiresAt = Date.now() + Math.round(days * 86400000);
  }
  const token = randomToken(32);
  const id = crypto.randomUUID();
  const now = Date.now();
  await run(env,
    `INSERT INTO share_links (id, project_id, token_hash, role, expires_at, revoked_at, created_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?)`,
    id, projectId, await sha256Hex(token), body.role, expiresAt, now);
  await touchProject(env, projectId);
  // The plaintext token is returned only in this response.
  return jsonResponse(request, env, 201, {
    shareLink: { id, role: body.role, expiresAt, createdAt: now },
    token,
  });
}

async function handleListShareLinks(request, env, projectId) {
  const row = await getProjectRow(env, projectId);
  const actor = await resolveProjectActor(request, env, row);
  requireOwner(actor);
  const rows = await all(env,
    'SELECT * FROM share_links WHERE project_id = ? ORDER BY created_at DESC', projectId);
  return jsonResponse(request, env, 200, {
    shareLinks: rows.map((r) => ({
      id: r.id, role: r.role, expiresAt: r.expires_at ?? null,
      revokedAt: r.revoked_at ?? null, createdAt: r.created_at,
    })),
  });
}

async function handleRevokeShareLink(request, env, projectId, linkId) {
  const row = await getProjectRow(env, projectId);
  const actor = await resolveProjectActor(request, env, row, { mutation: true });
  requireOwner(actor);
  const result = await run(env,
    `UPDATE share_links SET revoked_at = ?
     WHERE id = ? AND project_id = ? AND revoked_at IS NULL`,
    Date.now(), linkId, projectId);
  if (!changesOf(result)) throw notFound('share_link_not_found', '共有リンクが見つかりません');
  await touchProject(env, projectId);
  return jsonResponse(request, env, 200, { ok: true });
}

// ---------------------------------------------------------- comment routes -
async function handleCreateComment(request, env, projectId, versionId) {
  const row = await getProjectRow(env, projectId);
  const actor = await resolveProjectActor(request, env, row, { mutation: true });
  requireCanComment(actor);
  if (actor.role !== 'owner') {
    checkOriginForMutation(request, env);
    await rateLimit(env, `guest-write:${clientIp(request)}:${projectId}`, 30);
  }
  const version = await first(env,
    'SELECT * FROM versions WHERE id = ? AND project_id = ?', versionId, projectId);
  if (!version) throw notFound('version_not_found', '版が見つかりません');
  const body = await readJsonBody(request);
  const text = reqString(body.text, 'text', 2000);
  const time = Number(body.time);
  if (!Number.isFinite(time) || time < 0 || time > 86400) {
    throw badRequest('validation_error', 'time が不正です');
  }
  let pinX = null;
  let pinY = null;
  if (body.pin !== undefined && body.pin !== null) {
    const x = Number(body.pin.x);
    const y = Number(body.pin.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 100 || y < 0 || y > 100) {
      throw badRequest('validation_error', 'pin が不正です');
    }
    pinX = x;
    pinY = y;
  }
  const authorName = actor.role === 'owner' ? actor.name : actor.displayName;
  // Server-side numbering: claim next_number atomically, retry on conflict.
  // Numbers are monotonic per version and never reused.
  for (let attempt = 0; attempt < 10; attempt++) {
    const current = await first(env,
      'SELECT next_number FROM versions WHERE id = ?', versionId);
    if (!current) throw notFound('version_not_found', '版が見つかりません');
    const number = current.next_number;
    const claim = await run(env,
      'UPDATE versions SET next_number = next_number + 1 WHERE id = ? AND next_number = ?',
      versionId, number);
    if (!changesOf(claim)) continue; // someone else claimed it; retry
    const now = Date.now();
    const id = crypto.randomUUID();
    try {
      await run(env,
        `INSERT INTO comments
           (id, version_id, number, time_sec, pin_x, pin_y, text, status,
            author_name, author_role, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '未対応', ?, ?, ?, ?)`,
        id, versionId, number, time, pinX, pinY, text,
        authorName, actor.role, now, now);
    } catch (err) {
      if (String(err && err.message).includes('UNIQUE')) continue;
      throw err;
    }
    await touchProject(env, projectId);
    const comment = commentShape({
      id, number, time_sec: time, pin_x: pinX, pin_y: pinY, text,
      status: '未対応', author_name: authorName, author_role: actor.role,
      created_at: now, updated_at: now,
    }, []);
    return jsonResponse(request, env, 201, { comment });
  }
  throw new ApiError(409, 'numbering_conflict', '番号採番が競合しました。再試行してください');
}

// Loads comment + its project for /api/comments/:id routes.
async function loadCommentContext(env, commentId) {
  const comment = await first(env, 'SELECT * FROM comments WHERE id = ?', commentId);
  if (!comment) throw notFound('comment_not_found', 'コメントが見つかりません');
  const version = await first(env, 'SELECT * FROM versions WHERE id = ?', comment.version_id);
  if (!version) throw notFound('version_not_found', '版が見つかりません');
  const project = await getProjectRow(env, version.project_id);
  return { comment, version, project };
}

async function handlePatchComment(request, env, commentId) {
  const { project } = await loadCommentContext(env, commentId);
  const actor = await resolveProjectActor(request, env, project, { mutation: true });
  if (actor.role === 'view') throw forbidden('view_only', '閲覧用リンクでは変更できません');
  if (actor.role !== 'owner') checkOriginForMutation(request, env);
  const body = await readJsonBody(request);
  if (!COMMENT_STATUSES.includes(body.status)) {
    throw badRequest('validation_error', 'status が不正です');
  }
  if (actor.role !== 'owner' && body.status === '確認OK') {
    throw forbidden('owner_only', '確認OKはオーナーのみ設定できます');
  }
  await run(env, 'UPDATE comments SET status = ?, updated_at = ? WHERE id = ?',
    body.status, Date.now(), commentId);
  await touchProject(env, project.id);
  const { comment } = await loadCommentContext(env, commentId);
  const replies = await all(env,
    'SELECT * FROM replies WHERE comment_id = ? ORDER BY created_at ASC, id ASC', commentId);
  return jsonResponse(request, env, 200,
    { comment: commentShape(comment, replies.map(replyShape)) });
}

async function handleDeleteComment(request, env, commentId) {
  const { project } = await loadCommentContext(env, commentId);
  const actor = await resolveProjectActor(request, env, project, { mutation: true });
  requireOwner(actor);
  await run(env, 'DELETE FROM comments WHERE id = ?', commentId);
  await touchProject(env, project.id);
  return jsonResponse(request, env, 200, { ok: true });
}

async function handleCreateReply(request, env, commentId) {
  const { project } = await loadCommentContext(env, commentId);
  const actor = await resolveProjectActor(request, env, project, { mutation: true });
  requireCanComment(actor);
  if (actor.role !== 'owner') {
    checkOriginForMutation(request, env);
    await rateLimit(env, `guest-write:${clientIp(request)}:${project.id}`, 30);
  }
  const body = await readJsonBody(request);
  const text = reqString(body.text, 'text', 2000);
  const authorName = actor.role === 'owner' ? actor.name : actor.displayName;
  const now = Date.now();
  const id = crypto.randomUUID();
  await run(env,
    `INSERT INTO replies (id, comment_id, text, author_name, author_role, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    id, commentId, text, authorName, actor.role, now);
  await touchProject(env, project.id);
  return jsonResponse(request, env, 201, {
    reply: { id, text, authorName, authorRole: actor.role, createdAt: now },
  });
}

// -------------------------------------------------------------- Box routes -
async function handleBoxFolderItems(request, env, folderId, url) {
  const actor = await resolveOwnerActor(request, env);
  const params = new URLSearchParams({
    fields: BOX_ENTRY_FIELDS, limit: '200', usemarker: 'true',
  });
  const marker = url.searchParams.get('marker');
  if (marker) params.set('marker', marker);
  const data = await boxApi(env, actor.ownerId,
    `${BOX_API}/folders/${encodeURIComponent(folderId)}/items?${params.toString()}`);
  return jsonResponse(request, env, 200, {
    entries: (data.entries || []).map(boxEntryShape),
    nextMarker: data.next_marker ?? null,
  });
}

async function handleBoxSearch(request, env, url) {
  const actor = await resolveOwnerActor(request, env);
  const q = (url.searchParams.get('q') || '').trim();
  if (!q) throw badRequest('validation_error', 'q は必須です');
  if (q.length > 200) throw badRequest('validation_error', 'q が長すぎます');
  const params = new URLSearchParams({
    query: q, type: 'file', file_extensions: 'mp4,mov,webm,m4v',
    fields: BOX_ENTRY_FIELDS, limit: '50',
  });
  const data = await boxApi(env, actor.ownerId, `${BOX_API}/search?${params.toString()}`);
  return jsonResponse(request, env, 200, {
    entries: (data.entries || []).map(boxEntryShape),
    nextMarker: data.next_marker ?? null,
  });
}

async function ensureUploadFolder(env, ownerId) {
  const owner = await first(env, 'SELECT * FROM owners WHERE id = ?', ownerId);
  if (owner && owner.box_upload_folder_id) return owner.box_upload_folder_id;
  let folderId;
  try {
    const created = await boxApi(env, ownerId, `${BOX_API}/folders`, {
      method: 'POST',
      body: { name: '動画チェックツール', parent: { id: '0' } },
    });
    folderId = String(created.id);
  } catch (err) {
    // Folder already exists: Box 409 item_name_in_use carries the conflict id.
    const conflictId = err.boxData?.context_info?.conflicts?.[0]?.id;
    if (err.boxStatus === 409 && conflictId) {
      folderId = String(conflictId);
    } else {
      throw err;
    }
  }
  await run(env, 'UPDATE owners SET box_upload_folder_id = ? WHERE id = ?',
    folderId, ownerId);
  return folderId;
}

async function handleBoxUploadToken(request, env) {
  const actor = await resolveOwnerActor(request, env, { mutation: true });
  const body = await readJsonBody(request);
  let folderId = optString(
    body.folderId === undefined || body.folderId === null ? null : String(body.folderId),
    'folderId', 64);
  if (!folderId) folderId = await ensureUploadFolder(env, actor.ownerId);
  const { token, expiresIn } = await downscopeToken(env, actor.ownerId,
    'base_upload', `${BOX_API}/folders/${folderId}`);
  return jsonResponse(request, env, 200, { token, folderId, expiresIn });
}

async function loadBoxVersion(env, projectId, versionId) {
  const version = await first(env,
    'SELECT * FROM versions WHERE id = ? AND project_id = ?', versionId, projectId);
  if (!version) throw notFound('version_not_found', '版が見つかりません');
  if (version.source_type !== 'box' || !version.box_file_id) {
    throw badRequest('not_box_version', 'Box版ではありません');
  }
  return version;
}

async function handlePreviewToken(request, env, projectId, versionId) {
  const row = await getProjectRow(env, projectId);
  await resolveProjectActor(request, env, row); // owner or guest (any role)
  const version = await loadBoxVersion(env, projectId, versionId);
  const { token, expiresIn } = await downscopeToken(env, row.owner_id,
    'base_preview', `${BOX_API}/files/${version.box_file_id}`);
  return jsonResponse(request, env, 200,
    { token, fileId: version.box_file_id, expiresIn });
}

async function handleEmbedLink(request, env, projectId, versionId) {
  const row = await getProjectRow(env, projectId);
  await resolveProjectActor(request, env, row); // owner or guest (any role)
  const version = await loadBoxVersion(env, projectId, versionId);
  const file = await boxApi(env, row.owner_id,
    `${BOX_API}/files/${encodeURIComponent(version.box_file_id)}?fields=expiring_embed_link`);
  const link = file.expiring_embed_link;
  if (!link || !link.url) {
    throw new ApiError(502, 'box_embed_link_failed', '埋め込みリンクを取得できませんでした');
  }
  return jsonResponse(request, env, 200, {
    url: link.url,
    expiresIn: link.expires_in ?? link.expiresIn ?? null,
  });
}

// ----------------------------------------------------------------- router --
export async function handleRequest(request, env) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const seg = url.pathname.split('/').filter(Boolean).map((s) => {
    try { return decodeURIComponent(s); } catch { return s; }
  });
  try {
    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { ...corsHeaders(request, env), 'Access-Control-Max-Age': '86400' },
      });
    }
    if (method === 'GET' && url.pathname === '/health') {
      return jsonResponse(request, env, 200, { ok: true });
    }
    if (method === 'GET' && url.pathname === '/auth/box/start') {
      return await handleBoxStart(request, env, url);
    }
    if (method === 'GET' && url.pathname === '/auth/box/callback') {
      return await handleBoxCallback(request, env, url);
    }
    if (method === 'POST' && url.pathname === '/auth/logout') {
      return await handleLogout(request, env);
    }
    if (method === 'POST' && url.pathname === '/auth/box/disconnect') {
      return await handleBoxDisconnect(request, env);
    }
    if (method === 'GET' && url.pathname === '/api/me') {
      return await handleMe(request, env);
    }
    if (method === 'GET' && url.pathname === '/api/share/project') {
      return await handleShareProject(request, env);
    }
    if (seg[0] === 'api' && seg[1] === 'box') {
      if (method === 'GET' && seg[2] === 'folders' && seg[4] === 'items' && seg.length === 5) {
        return await handleBoxFolderItems(request, env, seg[3], url);
      }
      if (method === 'GET' && seg[2] === 'search' && seg.length === 3) {
        return await handleBoxSearch(request, env, url);
      }
      if (method === 'POST' && seg[2] === 'upload-token' && seg.length === 3) {
        return await handleBoxUploadToken(request, env);
      }
    }
    if (seg[0] === 'api' && seg[1] === 'projects') {
      if (seg.length === 2 && method === 'GET') return await handleListProjects(request, env);
      if (seg.length === 2 && method === 'POST') return await handleCreateProject(request, env);
      const projectId = seg[2];
      if (seg.length === 3 && method === 'GET') return await handleGetProject(request, env, projectId);
      if (seg.length === 3 && method === 'PATCH') return await handlePatchProject(request, env, projectId);
      if (seg.length === 3 && method === 'DELETE') return await handleDeleteProject(request, env, projectId);
      if (seg.length === 4 && seg[3] === 'changes' && method === 'GET') {
        return await handleChanges(request, env, projectId, url);
      }
      if (seg.length === 4 && seg[3] === 'versions' && method === 'POST') {
        return await handleCreateUrlVersion(request, env, projectId);
      }
      if (seg.length === 5 && seg[3] === 'versions' && seg[4] === 'box' && method === 'POST') {
        return await handleCreateBoxVersion(request, env, projectId);
      }
      if (seg.length === 4 && seg[3] === 'share-links' && method === 'POST') {
        return await handleCreateShareLink(request, env, projectId);
      }
      if (seg.length === 4 && seg[3] === 'share-links' && method === 'GET') {
        return await handleListShareLinks(request, env, projectId);
      }
      if (seg.length === 5 && seg[3] === 'share-links' && method === 'DELETE') {
        return await handleRevokeShareLink(request, env, projectId, seg[4]);
      }
      if (seg.length === 6 && seg[3] === 'versions' && seg[5] === 'comments' && method === 'POST') {
        return await handleCreateComment(request, env, projectId, seg[4]);
      }
      if (seg.length === 6 && seg[3] === 'versions' && seg[5] === 'preview-token' && method === 'GET') {
        return await handlePreviewToken(request, env, projectId, seg[4]);
      }
      if (seg.length === 6 && seg[3] === 'versions' && seg[5] === 'embed-link' && method === 'GET') {
        return await handleEmbedLink(request, env, projectId, seg[4]);
      }
    }
    if (seg[0] === 'api' && seg[1] === 'comments' && seg[2]) {
      if (seg.length === 3 && method === 'PATCH') return await handlePatchComment(request, env, seg[2]);
      if (seg.length === 3 && method === 'DELETE') return await handleDeleteComment(request, env, seg[2]);
      if (seg.length === 4 && seg[3] === 'replies' && method === 'POST') {
        return await handleCreateReply(request, env, seg[2]);
      }
    }
    throw notFound('not_found', 'エンドポイントが見つかりません');
  } catch (err) {
    if (err instanceof ApiError) {
      return jsonResponse(request, env, err.status,
        { error: err.code, message: err.message }, err.headers);
    }
    console.error('unhandled error', err);
    return jsonResponse(request, env, 500,
      { error: 'internal_error', message: 'サーバーエラーが発生しました' });
  }
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
