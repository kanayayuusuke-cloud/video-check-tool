-- Video review tool (collaborative) -- D1 schema
-- Apply with: wrangler d1 execute <db-name> --file=./schema.sql
-- All timestamps are epoch milliseconds (INTEGER).
-- Secrets/tokens are never stored in plaintext:
--   box_tokens.*_enc  = AES-GCM ciphertext (iv prepended, base64url)
--   sessions.id_hash  = sha256 hex of the session id
--   oauth_states.state_hash / share_links.token_hash = sha256 hex

CREATE TABLE IF NOT EXISTS owners (
  id                   TEXT PRIMARY KEY,
  box_user_id          TEXT NOT NULL UNIQUE,
  name                 TEXT NOT NULL DEFAULT '',
  login                TEXT NOT NULL DEFAULT '',
  box_upload_folder_id TEXT,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS box_tokens (
  owner_id          TEXT PRIMARY KEY REFERENCES owners(id) ON DELETE CASCADE,
  access_token_enc  TEXT NOT NULL,
  refresh_token_enc TEXT NOT NULL,
  expires_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id_hash    TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states(expires_at);

CREATE TABLE IF NOT EXISTS projects (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL REFERENCES owners(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT '進行中'
             CHECK (status IN ('進行中', '確認中', '承認済み', '完了')),
  rev        INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS versions (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('url', 'box')),
  url         TEXT,
  embed_type  TEXT,
  box_file_id TEXT,
  file_name   TEXT,
  file_size   INTEGER,
  next_number INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_versions_project ON versions(project_id, created_at);

CREATE TABLE IF NOT EXISTS comments (
  id          TEXT PRIMARY KEY,
  version_id  TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
  number      INTEGER NOT NULL,
  time_sec    REAL NOT NULL DEFAULT 0,
  pin_x       REAL,
  pin_y       REAL,
  text        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT '未対応'
              CHECK (status IN ('未対応', '対応中', '修正済み', '確認OK')),
  author_name TEXT NOT NULL,
  author_role TEXT NOT NULL CHECK (author_role IN ('owner', 'edit')),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (version_id, number)
);
CREATE INDEX IF NOT EXISTS idx_comments_version ON comments(version_id, number);

CREATE TABLE IF NOT EXISTS replies (
  id          TEXT PRIMARY KEY,
  comment_id  TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  text        TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_role TEXT NOT NULL CHECK (author_role IN ('owner', 'edit')),
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_replies_comment ON replies(comment_id, created_at);

CREATE TABLE IF NOT EXISTS share_links (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  role       TEXT NOT NULL CHECK (role IN ('edit', 'view')),
  expires_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_share_links_project ON share_links(project_id, created_at);

-- Fixed-window (per minute) rate limiting. `key` includes the window bucket.
CREATE TABLE IF NOT EXISTS rate_limits (
  key          TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);
