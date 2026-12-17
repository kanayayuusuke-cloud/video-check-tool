"use strict";
/*
 * 動画チェックツール
 *
 * モード:
 *  - デモ版: config.js の apiBaseUrl が空。データはこのブラウザ内
 *    （localStorage + IndexedDB）に保存され、オフラインで動く。
 *  - 共同編集版: apiBaseUrl 設定時。RemoteAdapter（remote.js）経由で
 *    バックエンド（Cloudflare Worker + Box API）と通信する。
 *    オーナーはBoxログイン、ゲストは共有リンク（#share=TOKEN）+表示名のみ。
 *
 * Project: {id,name,status,rev,createdAt,updatedAt,versions:[Version]}
 * Version: {id,name,sourceType:"url"|"file"|"box",url,embedType,boxFileId,
 *           fileName,fileSize,nextNumber,comments:[Comment],createdAt}
 * Comment: {id,number,time,pin:{x,y}|null,text,status,authorName,authorRole,
 *           createdAt,updatedAt,replies:[{id,text,authorName,authorRole,createdAt}]}
 */

/* ---------- 設定・モード判定 ---------- */
const CONFIG = window.VIDEO_CHECK_CONFIG || {};
const API_BASE = String(CONFIG.apiBaseUrl || "").replace(/\/+$/, "");
const REMOTE = !!API_BASE;

function parseShareToken() {
  const hash = location.hash || "";
  let m = hash.match(/[#&]share=([^&]+)/);
  if (m) return decodeURIComponent(m[1]);
  m = hash.match(/#\/share\/([^/?&]+)/);
  if (m) return decodeURIComponent(m[1]);
  return "";
}
const SHARE_TOKEN = REMOTE ? parseShareToken() : "";
const IS_GUEST = !!SHARE_TOKEN;
const NAME_KEY = "video-check-display-name";

/* ---------- デモ版データ層 ---------- */
const LocalAdapter = {
  KEY: "video-check-tool-v1",
  async loadProjects() {
    try {
      const raw = localStorage.getItem(this.KEY);
      const data = raw ? JSON.parse(raw) : [];
      return Array.isArray(data) ? data : [];
    } catch (e) { return []; }
  },
  async saveProjects(projects) {
    localStorage.setItem(this.KEY, JSON.stringify(projects));
  },
  _db() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open("video-check-tool", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("files");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },
  async putFile(versionId, blob) {
    const db = await this._db();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("files", "readwrite");
      tx.objectStore("files").put(blob, versionId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },
  async getFile(versionId) {
    const db = await this._db();
    return new Promise((resolve, reject) => {
      const req = db.transaction("files").objectStore("files").get(versionId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  },
  async deleteFile(versionId) {
    const db = await this._db();
    return new Promise((resolve) => {
      const tx = db.transaction("files", "readwrite");
      tx.objectStore("files").delete(versionId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  },
};
const remote = REMOTE ? new window.RemoteAdapter(API_BASE) : null;

/* ---------- 状態 ---------- */
const $ = (id) => document.getElementById(id);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
const OPEN_STATUSES = ["未対応", "対応中"];
const RESOLVED_STATUSES = ["修正済み", "確認OK"];
const COMMENT_STATUSES = ["未対応", "対応中", "修正済み", "確認OK"];

let projects = [];
let currentProjectId = null;
let currentVersionId = null;
let actor = { role: REMOTE ? "guest" : "demo", name: "" }; // owner|edit|view|demo
let ownerInfo = null;
let pendingPin = null;
let pinMode = false;
let player = null; // {kind, el, objectUrl, boxPreview, pollTimer}
let currentTimeSec = 0;
let durationSec = 0;
let commentTimeSec = 0;      // コメント欄の時刻チップ
let selectedCommentId = null;
let activeCommentId = null;
let pollingTimer = null;
let lastPlayerSignature = "";

const canEdit = () => actor.role === "demo" || actor.role === "owner" || actor.role === "edit";
const canManage = () => actor.role === "demo" || actor.role === "owner";
const myName = () => actor.name || (actor.role === "demo" ? "あなた" : "ゲスト");

/* ---------- 小道具 ---------- */
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return (h ? h + ":" : "") + mm + ":" + String(s).padStart(2, "0");
}
function parseTime(str) {
  const parts = String(str || "").trim().split(":").map((p) => Number(p));
  if (!parts.length || parts.some((p) => Number.isNaN(p) || p < 0)) return null;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}
function fmtSize(bytes) {
  if (!bytes && bytes !== 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let n = bytes, i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + units[i];
}
function relTime(ts) {
  if (!ts) return "";
  const diff = Date.now() - ts;
  if (diff < 60 * 1000) return "たった今";
  if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + "分前";
  if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / 3600000) + "時間前";
  if (diff < 30 * 24 * 60 * 60 * 1000) return Math.floor(diff / 86400000) + "日前";
  return new Date(ts).toLocaleDateString("ja-JP");
}
function toast(msg) {
  const t = $("toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { t.hidden = true; }, 3800);
}
function avatarHtml(name, role, small) {
  const initial = esc((name || "?").trim().charAt(0) || "?");
  return '<span class="avatar' + (small ? " small" : "") +
    (role === "edit" || role === "view" ? " guest" : "") + '">' + initial + "</span>";
}
async function persist() {
  if (REMOTE) return; // 共同編集版はAPI経由で保存済み
  try { await LocalAdapter.saveProjects(projects); }
  catch (e) { toast("保存できませんでした。ブラウザの保存容量を確認してください。"); }
}
function normalizeProject(p) {
  if (!p) return p;
  p.status = p.status || "進行中";
  p.versions = Array.isArray(p.versions) ? p.versions : [];
  for (const v of p.versions) {
    v.comments = Array.isArray(v.comments) ? v.comments : [];
    v.nextNumber = v.nextNumber ||
      (v.comments.reduce((a, c) => Math.max(a, c.number || 0), 0) + 1);
    for (const c of v.comments) {
      c.replies = Array.isArray(c.replies) ? c.replies : [];
      c.status = c.status || "未対応";
    }
  }
  return p;
}
function currentProject() { return projects.find((p) => p.id === currentProjectId) || null; }
function currentVersion() {
  const p = currentProject();
  return p ? (p.versions.find((v) => v.id === currentVersionId) || p.versions[0] || null) : null;
}
function openCount(version) {
  return version.comments.filter((c) => OPEN_STATUSES.includes(c.status)).length;
}
function projectOpenCount(p) { return p.versions.reduce((a, v) => a + openCount(v), 0); }
function touch() { const p = currentProject(); if (p) p.updatedAt = Date.now(); }
function apiFail(err, fallback) {
  toast(window.friendlyApiError ? window.friendlyApiError(err) : (fallback || "エラーが発生しました"));
}

/* ---------- URL判定 ---------- */
function detectSource(url) {
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  const host = u.hostname.replace(/^www\./, "");
  if (host === "youtube.com" || host === "m.youtube.com" || host === "youtu.be" || host === "youtube-nocookie.com") {
    let id = u.searchParams.get("v");
    if (!id) {
      const m = u.pathname.match(/\/(?:shorts|embed|live)\/([\w-]{6,})/) ||
                (host === "youtu.be" ? u.pathname.match(/\/([\w-]{6,})/) : null);
      if (m) id = m[1];
    }
    if (id) return { embedType: "youtube", embedUrl: "https://www.youtube.com/embed/" + id + "?enablejsapi=1&rel=0",
                     thumb: "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg" };
  }
  if (host === "vimeo.com" || host === "player.vimeo.com") {
    const m = u.pathname.match(/(\d{5,})/);
    if (m) return { embedType: "vimeo", embedUrl: "https://player.vimeo.com/video/" + m[1] };
  }
  if (host === "app.box.com" || host.endsWith(".app.box.com") || host === "box.com") {
    const m = u.pathname.match(/\/s\/([\w-]+)/);
    if (m) return { embedType: "box", embedUrl: "https://" + host + "/embed/s/" + m[1] };
  }
  if (host === "drive.google.com") {
    const m = u.pathname.match(/\/file\/d\/([\w-]+)/) || u.search.match(/[?&]id=([\w-]+)/);
    if (m) return { embedType: "drive", embedUrl: "https://drive.google.com/file/d/" + m[1] + "/preview" };
  }
  return { embedType: "video" };
}
function sourceLabel(v) {
  if (!v) return "";
  if (v.sourceType === "box") return "Box";
  if (v.sourceType === "file") return "ファイル";
  const t = v.embedType || (detectSource(v.url || "") || {}).embedType;
  return { youtube: "YouTube", vimeo: "Vimeo", drive: "Googleドライブ",
           box: "Box共有リンク", video: "動画URL" }[t] || "動画";
}

/* ---------- 画面切り替え・ヘッダー ---------- */
function showView(name) {
  $("loginView").hidden = name !== "login";
  $("listView").hidden = name !== "list";
  $("reviewView").hidden = name !== "review";
}
function renderHeader() {
  const badge = $("modeBadge");
  const note = $("privacyNote");
  const auth = $("authArea");
  auth.innerHTML = "";
  if (!REMOTE) {
    badge.textContent = "デモ版";
    note.textContent = "データはこのブラウザ内に保存されます（共有リンクで共同コメントできる版は config.js で接続）。";
    return;
  }
  if (IS_GUEST) {
    badge.textContent = actor.role === "view" ? "共有リンク（閲覧のみ）" : "共有リンク";
    note.textContent = "共有リンクで参加中です。コメントはすぐに相手へ共有されます。";
    const name = document.createElement("span");
    name.className = "auth-name";
    name.textContent = myName();
    const change = document.createElement("button");
    change.className = "btn btn-ghost btn-small";
    change.type = "button";
    change.textContent = "名前を変更";
    change.addEventListener("click", () => openNameModal(true));
    auth.append(name, change);
    return;
  }
  badge.textContent = "共同編集";
  note.textContent = "Box連携で動画を管理し、共有リンクで外注さんと共同コメントできます。";
  if (ownerInfo) {
    const name = document.createElement("span");
    name.className = "auth-name";
    name.textContent = ownerInfo.name || "オーナー";
    const disconnect = document.createElement("button");
    disconnect.className = "btn btn-ghost btn-small";
    disconnect.type = "button";
    disconnect.textContent = "Box連携解除";
    disconnect.addEventListener("click", async () => {
      if (!confirm("Boxとの連携を解除しますか？共有リンクやコメントは残りますが、Boxの動画は再生できなくなります。")) return;
      try { await remote.disconnectBox(); toast("Box連携を解除しました"); }
      catch (e) { apiFail(e); }
    });
    const logout = document.createElement("button");
    logout.className = "btn btn-ghost btn-small";
    logout.type = "button";
    logout.textContent = "ログアウト";
    logout.addEventListener("click", async () => {
      try { await remote.logout(); } catch (e) { /* ログアウト失敗でも画面は戻す */ }
      ownerInfo = null; actor = { role: "guest", name: "" };
      stopPolling(); teardownPlayer();
      renderHeader(); showView("login");
    });
    auth.append(name, disconnect, logout);
  }
}
function applyModeChrome() {
  // デモ版だけの要素 / 共同編集版だけの要素
  $("importLabel").hidden = REMOTE;
  $("emptyImportHint").hidden = REMOTE;
  $("boxTabBtn").hidden = !REMOTE;
  $("fileTabBtn").textContent = REMOTE ? "Boxへアップロード" : "ファイルを登録";
  $("filePanelHint").textContent = REMOTE
    ? "動画ファイルを選ぶと、あなたのBoxへアップロードされて新しい版として登録されます（20MB以上は分割アップロードで進捗が表示されます）。"
    : "この端末の動画ファイルを選んでください。デモ版ではファイルはこのブラウザ内（IndexedDB）に保存されます。大きなファイルはブラウザの保存容量を超える場合があります。その場合はYouTube限定公開・Vimeo・GoogleドライブのURL登録がおすすめです。";
  $("footerNote").textContent = REMOTE
    ? "動画チェックツール（オープンソース / MIT）— 共同編集モード。動画はBoxに保存され、共有リンクで共同コメントできます。"
    : "動画チェックツール（オープンソース / MIT）— デモモードではデータはこのブラウザ内に保存されます。";
  $("exportHint").textContent = REMOTE
    ? "JSONはバックアップ用です。相手との共有は右上の「共有」ボタンから共有リンクを発行してください。Boxの動画そのものはJSONに含まれません。"
    : "JSONを相手に渡すと、相手もこのページで同じプロジェクトを開けます。URL登録の動画はそのまま再生できますが、端末ファイルで登録した動画はJSONに含まれません（相手側で同じファイルを登録し直してください）。";
}

/* ---------- 一覧 ---------- */
function renderList() {
  const q = $("searchInput").value.trim().toLowerCase();
  const filter = $("projectFilter").value;
  const grid = $("projectGrid");
  grid.innerHTML = "";
  const visible = projects.filter((p) => {
    if (q && !p.name.toLowerCase().includes(q)) return false;
    if (filter === "open") return projectOpenCount(p) > 0;
    if (filter !== "all") return p.status === filter;
    return true;
  });
  $("emptyState").hidden = projects.length !== 0;
  if (!visible.length && projects.length) {
    grid.innerHTML = '<p class="hint">条件に合うプロジェクトがありません。</p>';
  }
  for (const p of visible) {
    const latest = p.versions[p.versions.length - 1];
    const open = projectOpenCount(p);
    const total = p.versions.reduce((a, v) => a + v.comments.length, 0);
    const src = latest && latest.sourceType === "url" ? detectSource(latest.url) : null;
    const card = document.createElement("div");
    card.className = "card";
    card.setAttribute("role", "button");
    card.tabIndex = 0;
    card.innerHTML =
      '<div class="card-thumb">' +
        (src && src.thumb ? '<img alt="" src="' + esc(src.thumb) + '">' :
          '<span class="play"><svg viewBox="0 0 24 24"><polygon points="6,3 21,12 6,21" fill="#fff"/></svg></span>') +
        (latest ? '<span class="thumb-source">' + esc(sourceLabel(latest)) + "</span>" : "") +
        (latest && latest.duration ? '<span class="thumb-duration">' + fmtTime(latest.duration) + "</span>" : "") +
      "</div>" +
      '<div class="card-body"><h2>' + esc(p.name) + "</h2>" +
      '<div class="card-meta"><span class="badge">' + esc(p.status) + "</span>" +
      (open ? '<span class="badge open">未対応 ' + open + "件</span>" :
              total ? '<span class="badge done">対応完了</span>' : "") +
      "<span>版 " + p.versions.length + "</span><span>コメント " + total + "件</span>" +
      "<span>" + esc(relTime(p.updatedAt)) + "に更新</span></div></div>" +
      '<div class="card-actions">' +
      '<button class="btn btn-primary" data-act="open">開く</button>' +
      '<button class="btn btn-ghost" data-act="export">JSON書き出し</button>' +
      (canManage() ? '<button class="btn btn-ghost btn-danger" data-act="delete">削除</button>' : "") +
      "</div>";
    const openIt = () => openProject(p.id);
    card.addEventListener("click", (e) => { if (!e.target.closest("button")) openIt(); });
    card.addEventListener("keydown", (e) => { if (e.key === "Enter") openIt(); });
    card.querySelector('[data-act="open"]').addEventListener("click", openIt);
    card.querySelector('[data-act="export"]').addEventListener("click", () => exportProject(p));
    const del = card.querySelector('[data-act="delete"]');
    if (del) del.addEventListener("click", () => deleteProject(p));
    grid.appendChild(card);
  }
}
async function deleteProject(p) {
  if (!confirm("プロジェクト「" + p.name + "」を削除しますか？コメントも消えます。")) return;
  try {
    if (REMOTE) await remote.deleteProject(p.id);
    else for (const v of p.versions) if (v.sourceType === "file") await LocalAdapter.deleteFile(v.id);
    projects = projects.filter((x) => x.id !== p.id);
    await persist(); renderList(); toast("削除しました");
  } catch (e) { apiFail(e); }
}
function exportProject(p) {
  const data = JSON.parse(JSON.stringify(p));
  for (const v of data.versions) if (v.sourceType === "file" || v.sourceType === "box") v.fileMissing = true;
  const blob = new Blob([JSON.stringify({ app: "video-check-tool", version: 1, project: data }, null, 2)],
    { type: "application/json" });
  downloadBlob(blob, p.name.replace(/[\\/:*?"<>|]/g, "_") + ".json");
  toast("JSONを書き出しました。動画ファイルそのものは含まれません。");
}
function downloadBlob(blob, filename) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
async function importProjectFile(file) {
  try {
    const data = JSON.parse(await file.text());
    const p = normalizeProject(data.project || data);
    if (!p || typeof p.name !== "string" || !Array.isArray(p.versions)) throw new Error("bad format");
    p.id = uid(); p.createdAt = p.createdAt || Date.now(); p.updatedAt = Date.now();
    for (const v of p.versions) {
      v.id = uid();
      if (v.sourceType === "file" || v.sourceType === "box") v.fileMissing = true;
      for (const c of v.comments) {
        c.id = uid();
        for (const r of c.replies) r.id = uid();
      }
    }
    projects.unshift(p);
    await persist(); renderList();
    toast("プロジェクト「" + p.name + "」を読み込みました");
  } catch (e) {
    toast("読み込めませんでした。このツールのJSONファイルか確認してください。");
  }
}

/* ---------- レビュー画面 ---------- */
function showList() {
  if (IS_GUEST) return; // ゲストは一覧を持たない
  teardownPlayer();
  currentProjectId = null; currentVersionId = null;
  showView("list");
  renderList();
}
async function openProject(id) {
  if (REMOTE && !IS_GUEST) {
    try {
      const data = await remote.getProject(id);
      const fresh = normalizeProject(data.project);
      const idx = projects.findIndex((p) => p.id === id);
      if (idx >= 0) projects[idx] = fresh; else projects.unshift(fresh);
      if (data.actor) actor = { role: data.actor.role, name: data.actor.name || actor.name };
    } catch (e) { apiFail(e); return; }
  }
  currentProjectId = id;
  const p = currentProject();
  if (!p) return;
  currentVersionId = p.versions.length ? p.versions[p.versions.length - 1].id : null;
  selectedCommentId = null; activeCommentId = null;
  showView("review");
  await renderReview({ remount: true });
}
function versionSignature(v) {
  return v ? [v.id, v.sourceType, v.url || "", v.boxFileId || ""].join("|") : "";
}
async function renderReview(opts) {
  const options = opts || {};
  const p = currentProject(); if (!p) return;
  const v = currentVersion();
  if (v) currentVersionId = v.id;
  $("reviewTitle").textContent = p.name;
  $("projectStatus").value = p.status;
  $("projectStatusWrap").hidden = !canManage();
  $("shareBtn").hidden = !(REMOTE && canManage());
  $("backBtn").hidden = IS_GUEST;
  $("toggleAddVersion").hidden = !canManage();
  $("currentVersionLabel").textContent = v
    ? "現在の版：" + v.name + "（全" + p.versions.length + "版・未対応" + openCount(v) + "件）"
    : "まだ版がありません";
  renderVersionTabs();
  $("noVersion").hidden = !!v;
  $("reviewBody").hidden = !v;
  $("mobileTabs").hidden = !v;
  $("noVersionHint").textContent = canManage()
    ? "「＋ 版を追加」から動画URLか動画ファイルを登録してください。"
    : "まだ動画が登録されていません。発行者が登録するのをお待ちください。";
  // コメント欄（権限で出し分け）
  $("commentForm").hidden = !canEdit();
  $("viewOnlyNote").hidden = canEdit();
  $("composerName").textContent = myName();
  $("composerAvatar").textContent = (myName().trim().charAt(0) || "?");
  $("composerAvatar").classList.toggle("guest", actor.role === "edit" || actor.role === "view");
  if (!v) { teardownPlayer(); lastPlayerSignature = ""; return; }
  if (options.remount || versionSignature(v) !== lastPlayerSignature) {
    await mountPlayer(v);
  }
  renderComments(); renderMarkers(); renderEditorPackage(); updateTimeUI(); updatePinDots();
}
function renderVersionTabs() {
  const p = currentProject();
  const host = $("versionTabs"); host.innerHTML = "";
  p.versions.forEach((v, i) => {
    const b = document.createElement("button");
    b.type = "button"; b.role = "tab";
    b.setAttribute("aria-selected", String(v.id === currentVersionId));
    b.className = "version-tab" + (v.id === currentVersionId ? " active" : "");
    const open = openCount(v);
    b.innerHTML = "<span>V" + (i + 1) + " " + esc(v.name) + "</span>" +
      (v.id === currentVersionId ? '<span class="v-current">現在の版</span>' : "") +
      (open ? '<span class="v-open">未対応' + open + "</span>" : "");
    b.title = sourceLabel(v) + (v.createdAt ? "・" + relTime(v.createdAt) + "に追加" : "");
    b.addEventListener("click", async () => {
      if (currentVersionId === v.id) return;
      currentVersionId = v.id;
      selectedCommentId = null; activeCommentId = null;
      await renderReview({ remount: true });
    });
    host.appendChild(b);
  });
}

/* ---------- プレイヤー ---------- */
function teardownPlayer() {
  if (player) {
    if (player.pollTimer) clearInterval(player.pollTimer);
    if (player.boxPreview) {
      try { player.boxPreview.destroy && player.boxPreview.destroy(); } catch (e) {}
      try { player.boxPreview.hide && player.boxPreview.hide(); } catch (e) {}
    }
    if (player.objectUrl) URL.revokeObjectURL(player.objectUrl);
  }
  player = null; currentTimeSec = 0; durationSec = 0;
  const host = $("playerHost");
  if (host) host.innerHTML = "";
  const fb = $("boxFallbackRow");
  if (fb) fb.hidden = true;
}
async function mountPlayer(v) {
  teardownPlayer();
  pendingPin = null; setPinMode(false); updatePinUI();
  commentTimeSec = 0; updateTimeChip();
  lastPlayerSignature = versionSignature(v);
  const host = $("playerHost");
  const note = $("playerNote");
  $("boxFallbackRow").hidden = true;
  $("openOriginalRow").hidden = true;

  if (v.sourceType === "box" && REMOTE) {
    await mountBoxPreview(v, host, note);
    return;
  }
  if (v.sourceType === "file" || (v.sourceType === "box" && !REMOTE)) {
    const blob = (!REMOTE && !v.fileMissing) ? await LocalAdapter.getFile(v.id) : null;
    if (!blob) {
      host.innerHTML = '<div class="empty"><h2>動画ファイルがこの端末にありません</h2>' +
        "<p>ファイル登録の動画は端末内に保存されるため、JSONでは移せません。「＋ 版を追加」から同じファイルを登録し直してください。</p></div>";
      note.textContent = (v.fileName || "動画ファイル") + (v.fileSize ? "（" + fmtSize(v.fileSize) + "）" : "");
      player = { kind: "missing", el: null };
      return;
    }
    const url = URL.createObjectURL(blob);
    mountNativeVideo(host, url);
    player.objectUrl = url;
    note.textContent = v.fileName + "（" + fmtSize(v.fileSize) + "）— デモ版ではこのブラウザ内に保存されています。";
    return;
  }
  const src = detectSource(v.url) || { embedType: "video" };
  if (src.embedType === "video") {
    mountNativeVideo(host, v.url);
    note.textContent = "動画URLを直接再生しています。";
  } else {
    host.innerHTML = '<iframe allow="autoplay; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>';
    const el = host.querySelector("iframe");
    el.src = src.embedUrl;
    player = { kind: src.embedType, el };
    note.textContent = {
      youtube: "YouTube埋め込み再生です。フレーム画像の切り出しはできないため、LINE用画像は代替図になります。",
      vimeo: "Vimeo埋め込み再生です。フレーム画像の切り出しはできないため、LINE用画像は代替図になります。",
      drive: "Googleドライブ埋め込み再生です。再生位置の取得・シーク・フレーム切り出しはできません。時刻は手で入力してください。",
      box: "Box共有リンクの埋め込み再生です。真っ白・再生できない場合は、Box側の共有リンク設定が「リンクを知っている全員」になっているか確認してください（社内のみ設定では埋め込み再生できません）。Boxのプレイヤーからは再生位置を取得できないため、コメントの時刻は手で入力してください。",
    }[src.embedType] || "";
    $("openOriginalLink").href = v.url;
    $("openOriginalRow").hidden = false;
    if (src.embedType === "youtube") startYouTubeListening(el);
    if (src.embedType === "vimeo") startVimeoListening(el);
  }
}
function mountNativeVideo(host, src) {
  host.innerHTML = '<video controls playsinline crossorigin="anonymous"></video>';
  const el = host.querySelector("video");
  el.src = src;
  player = { kind: "video", el };
  bindVideoEvents(el);
}
function bindVideoEvents(el) {
  el.addEventListener("loadedmetadata", () => {
    durationSec = el.duration || 0;
    const v = currentVersion();
    if (v && durationSec) v.duration = Math.round(durationSec);
    updateTimeUI(); renderMarkers();
  });
  el.addEventListener("timeupdate", () => {
    currentTimeSec = el.currentTime;
    updateTimeUI(); updateActiveComment(); updatePinDots();
  });
  el.addEventListener("play", () => { $("playBtn").textContent = "一時停止"; });
  el.addEventListener("pause", () => { $("playBtn").textContent = "再生"; });
}
function startYouTubeListening(iframe) {
  const send = () => { try { iframe.contentWindow.postMessage(JSON.stringify({ event: "listening", id: 1 }), "*"); } catch (e) {} };
  iframe.addEventListener("load", send);
  setTimeout(send, 800);
}
function startVimeoListening(iframe) {
  iframe.addEventListener("load", () => {
    try {
      iframe.contentWindow.postMessage(JSON.stringify({ method: "addEventListener", value: "timeupdate" }), "*");
      iframe.contentWindow.postMessage(JSON.stringify({ method: "addEventListener", value: "loaded" }), "*");
    } catch (e) {}
  });
}
window.addEventListener("message", (e) => {
  if (!player || !player.el || player.el.tagName !== "IFRAME" || e.source !== player.el.contentWindow) return;
  let data = e.data;
  try { if (typeof data === "string") data = JSON.parse(data); } catch (err) { return; }
  if (!data) return;
  if (player.kind === "youtube" && data.event === "infoDelivery" && data.info) {
    if (typeof data.info.currentTime === "number") currentTimeSec = data.info.currentTime;
    if (typeof data.info.duration === "number" && data.info.duration) { durationSec = data.info.duration; renderMarkers(); }
    updateTimeUI(); updateActiveComment();
  }
  if (player.kind === "vimeo" && data.event === "timeupdate" && data.data) {
    currentTimeSec = data.data.seconds || 0;
    if (data.data.duration) { durationSec = data.data.duration; renderMarkers(); }
    updateTimeUI(); updateActiveComment();
  }
});
function seekTo(sec) {
  sec = Math.max(0, Number(sec) || 0);
  currentTimeSec = sec;
  if (player && player.el) {
    if (player.kind === "video") {
      try { player.el.currentTime = sec; } catch (e) { /* メタデータ未読込など */ }
    } else if (player.kind === "youtube") {
      try { player.el.contentWindow.postMessage(JSON.stringify(
        { event: "command", func: "seekTo", args: [sec, true] }), "*"); } catch (e) {}
    } else if (player.kind === "vimeo") {
      try { player.el.contentWindow.postMessage(JSON.stringify(
        { method: "setCurrentTime", value: sec }), "*"); } catch (e) {}
    }
  }
  updateTimeUI(); updateActiveComment();
}
function togglePlay() {
  if (!player || !player.el) { toast("再生できる動画がありません"); return; }
  if (player.kind === "video") {
    if (player.el.paused) player.el.play().catch(() => {});
    else player.el.pause();
  } else if (player.kind === "youtube") {
    try { player.el.contentWindow.postMessage(JSON.stringify(
      { event: "command", func: "playVideo", args: [] }), "*"); } catch (e) {}
    toast("YouTubeはプレイヤー内のボタンでも再生・停止できます");
  } else if (player.kind === "vimeo") {
    try { player.el.contentWindow.postMessage(JSON.stringify({ method: "play" }), "*"); } catch (e) {}
  } else toast("この埋め込みでは外部から再生操作できません。プレイヤー内ボタンを使ってください。");
}
function updateTimeUI() {
  $("timeLabel").textContent = fmtTime(currentTimeSec) + " / " + fmtTime(durationSec);
  if (durationSec > 0 && document.activeElement !== $("seekBar")) {
    $("seekBar").value = Math.round((currentTimeSec / durationSec) * 1000);
  }
}
function renderMarkers() {
  const host = $("timelineMarkers"); host.innerHTML = "";
  const v = currentVersion(); if (!v) return;
  const maxT = durationSec || Math.max(60, ...v.comments.map((c) => c.time + 5));
  for (const c of v.comments) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "marker" + (OPEN_STATUSES.includes(c.status) ? "" : " done") +
      (c.id === activeCommentId ? " active" : "");
    b.style.left = Math.min(100, (c.time / maxT) * 100) + "%";
    b.title = "#" + c.number + " " + fmtTime(c.time) + " " + c.text;
    b.setAttribute("aria-label", b.title);
    b.dataset.commentId = c.id;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      seekTo(c.time);
      selectComment(c.id, true);
    });
    host.appendChild(b);
  }
}
/* 再生位置に一番近い「直前」のコメントをハイライト */
function updateActiveComment() {
  const v = currentVersion(); if (!v) return;
  let best = null;
  for (const c of v.comments) {
    if (c.time <= currentTimeSec + 0.5 && (!best || c.time > best.time ||
        (c.time === best.time && c.number > best.number))) best = c;
  }
  const nextId = best ? best.id : null;
  if (nextId === activeCommentId) return;
  activeCommentId = nextId;
  document.querySelectorAll("#commentList .comment").forEach((el) => {
    el.classList.toggle("active", el.dataset.commentId === activeCommentId);
  });
  document.querySelectorAll("#timelineMarkers .marker").forEach((el) => {
    el.classList.toggle("active", el.dataset.commentId === activeCommentId);
  });
  if (activeCommentId && $("followPlayback").checked &&
      player && player.kind === "video" && player.el && !player.el.paused) {
    const el = document.querySelector('#commentList .comment[data-comment-id="' + CSS.escape(activeCommentId) + '"]');
    if (el) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
}
function selectComment(id, scroll) {
  selectedCommentId = id;
  document.querySelectorAll("#commentList .comment").forEach((el) => {
    el.classList.toggle("selected", el.dataset.commentId === id);
  });
  if (scroll) {
    const el = document.querySelector('#commentList .comment[data-comment-id="' + CSS.escape(id) + '"]');
    if (el) el.scrollIntoView({ block: "center", behavior: "smooth" });
  }
}
/* 現在時刻付近のピンを動画上に表示 */
function updatePinDots() {
  const host = $("pinDots"); if (!host) return;
  const v = currentVersion();
  host.innerHTML = "";
  if (!v || pinMode) return;
  for (const c of v.comments) {
    if (!c.pin || Math.abs(c.time - currentTimeSec) > 1.5) continue;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pin-dot" + (OPEN_STATUSES.includes(c.status) ? "" : " done");
    b.style.left = c.pin.x + "%";
    b.style.top = c.pin.y + "%";
    b.textContent = c.number;
    b.title = "#" + c.number + " " + c.text;
    b.addEventListener("click", (e) => { e.stopPropagation(); selectComment(c.id, true); });
    host.appendChild(b);
  }
}

/* ---------- Boxプレビュー再生 ---------- */
let boxPreviewAssetsPromise = null;
function loadBoxPreviewAssets() {
  if (window.Box && window.Box.Preview) return Promise.resolve();
  if (boxPreviewAssetsPromise) return boxPreviewAssetsPromise;
  const tryLocale = (locale) => new Promise((resolve, reject) => {
    const base = "https://cdn01.boxcdn.net/platform/preview/3.171.0/" + locale + "/preview";
    const css = document.createElement("link");
    css.rel = "stylesheet"; css.href = base + ".css";
    document.head.appendChild(css);
    const script = document.createElement("script");
    script.src = base + ".js";
    script.onload = () => (window.Box && window.Box.Preview) ? resolve() : reject(new Error("no Box.Preview"));
    script.onerror = () => { css.remove(); script.remove(); reject(new Error("load failed")); };
    document.head.appendChild(script);
  });
  boxPreviewAssetsPromise = tryLocale("ja-JP").catch(() => tryLocale("en-US"));
  boxPreviewAssetsPromise.catch(() => { boxPreviewAssetsPromise = null; });
  return boxPreviewAssetsPromise;
}
async function mountBoxPreview(v, host, note) {
  const p = currentProject();
  host.innerHTML = '<div class="box-preview-host"></div>';
  const container = host.querySelector(".box-preview-host");
  player = { kind: "boxmanual", el: null, container };
  note.textContent = "Boxの動画を読み込んでいます…";
  const tokenGenerator = async () => {
    const data = await remote.previewToken(p.id, v.id);
    return data.token;
  };
  try {
    await loadBoxPreviewAssets();
  } catch (e) {
    note.textContent = "Boxプレイヤーを読み込めませんでした。埋め込み表示をお試しください。";
    $("boxFallbackRow").hidden = false;
    return;
  }
  if (!player || player.container !== container) return; // 途中で版が切り替わった
  try {
    const preview = new window.Box.Preview();
    player.boxPreview = preview;
    preview.show(v.boxFileId, tokenGenerator, {
      container,
      header: "none",
      showDownload: false,
    });
    if (preview.addListener) {
      preview.addListener("error", () => {
        note.textContent = "Boxプレイヤーで再生できませんでした。埋め込み表示をお試しください（時刻は手入力になります）。";
        $("boxFallbackRow").hidden = false;
      });
    }
  } catch (e) {
    note.textContent = "Boxプレイヤーを起動できませんでした。埋め込み表示をお試しください。";
    $("boxFallbackRow").hidden = false;
    return;
  }
  note.textContent = (v.fileName || "Boxの動画") + " — Boxで再生しています。";
  // プレイヤー内部の<video>を探して時刻取得・シークに使う（ベストエフォート）
  const startedAt = Date.now();
  player.pollTimer = setInterval(() => {
    if (!player || player.container !== container) return;
    const el = container.querySelector("video");
    if (el) {
      clearInterval(player.pollTimer);
      player.pollTimer = null;
      player.kind = "video";
      player.el = el;
      player.boxPreviewVideo = true;
      bindVideoEvents(el);
      if (el.duration) { durationSec = el.duration; updateTimeUI(); renderMarkers(); }
      note.textContent = (v.fileName || "Boxの動画") +
        " — Boxで再生しています。動画をクリックするとその時刻にコメントできます。";
      return;
    }
    if (Date.now() - startedAt > 15000) {
      clearInterval(player.pollTimer);
      player.pollTimer = null;
      note.textContent = "再生位置を自動取得できませんでした。コメントの時刻は手で入力してください。";
      $("boxFallbackRow").hidden = false;
    }
  }, 300);
}
async function openBoxEmbedFallback() {
  const p = currentProject(), v = currentVersion();
  if (!p || !v) return;
  try {
    const data = await remote.embedLink(p.id, v.id);
    teardownPlayer();
    lastPlayerSignature = versionSignature(v);
    const host = $("playerHost");
    host.innerHTML = '<iframe allow="autoplay; fullscreen" allowfullscreen></iframe>';
    const el = host.querySelector("iframe");
    el.src = data.url;
    player = { kind: "box", el };
    $("playerNote").textContent =
      "Box埋め込み表示です。再生位置を取得できないため、コメントの時刻は手で入力してください。";
    $("boxFallbackRow").hidden = true;
  } catch (e) { apiFail(e); }
}

/* ピン */
function setPinMode(on) {
  pinMode = on;
  $("pinOverlay").hidden = !on;
  $("pinModeBtn").setAttribute("aria-pressed", String(on));
  $("pinModeBtn").textContent = on ? "ピンの位置をクリック…" : "ピンを刺す";
  updatePinDots();
}
function updatePinUI() {
  const marker = $("pinMarker");
  if (pendingPin) {
    marker.hidden = false;
    marker.style.left = pendingPin.x + "%";
    marker.style.top = pendingPin.y + "%";
    $("pinState").textContent = "ピンあり（横" + Math.round(pendingPin.x) + "% / 縦" + Math.round(pendingPin.y) + "%）";
    $("clearPinBtn").hidden = false;
  } else {
    marker.hidden = true;
    $("pinState").textContent = "ピンなし";
    $("clearPinBtn").hidden = true;
  }
}
/* コメント時刻チップ */
function updateTimeChip() {
  $("timeChip").textContent = fmtTime(commentTimeSec);
  if (document.activeElement !== $("commentTime")) $("commentTime").value = fmtTime(commentTimeSec);
}
function setCommentTime(sec, focusText) {
  commentTimeSec = Math.max(0, Number(sec) || 0);
  updateTimeChip();
  if (focusText && canEdit()) {
    document.body.dataset.mobileTab = "comments";
    syncMobileTabs();
    $("commentText").focus();
  }
}

/* ---------- 共同編集の同期 ---------- */
/* 変更系APIのあと、プロジェクトを取り直してローカル状態へ反映する。
   現在の版・コメント下書き・返信下書きは保持する。 */
async function refreshProjectFromServer(opts) {
  const options = opts || {};
  const p = currentProject(); if (!p) return;
  const replyDrafts = {};
  document.querySelectorAll("#commentList .reply-form input").forEach((input) => {
    const card = input.closest(".comment");
    if (card && input.value) replyDrafts[card.dataset.commentId] = input.value;
  });
  const data = IS_GUEST ? await remote.shareProject() : await remote.getProject(p.id);
  const fresh = normalizeProject(data.project);
  if (data.actor) actor = { role: data.actor.role, name: data.actor.name || actor.name };
  const idx = projects.findIndex((x) => x.id === p.id);
  if (idx >= 0) projects[idx] = fresh; else projects.unshift(fresh);
  if (!fresh.versions.some((v) => v.id === currentVersionId)) {
    currentVersionId = fresh.versions.length ? fresh.versions[fresh.versions.length - 1].id : null;
  }
  await renderReview({ remount: !!options.remount });
  for (const [commentId, text] of Object.entries(replyDrafts)) {
    const card = document.querySelector('#commentList .comment[data-comment-id="' + CSS.escape(commentId) + '"]');
    const input = card && card.querySelector(".reply-form input");
    if (input) input.value = text;
  }
}
function startPolling() {
  stopPolling();
  if (!REMOTE) return;
  pollingTimer = setInterval(async () => {
    try {
      if (!$("reviewView").hidden && currentProject()) {
        const p = currentProject();
        const data = await remote.changes(p.id, p.rev);
        if (data && !data.unchanged && data.project) {
          const fresh = normalizeProject(data.project);
          const idx = projects.findIndex((x) => x.id === p.id);
          if (idx >= 0) projects[idx] = fresh;
          if (!fresh.versions.some((v) => v.id === currentVersionId)) {
            currentVersionId = fresh.versions.length ? fresh.versions[fresh.versions.length - 1].id : null;
          }
          // コメント欄の下書き（本文・時刻・ピン）はDOM側にあるのでそのまま保持される
          await renderReview({});
        }
      } else if (!$("listView").hidden && !IS_GUEST && ownerInfo) {
        const data = await remote.listProjects();
        projects = (data.projects || []).map(normalizeProject);
        renderList();
      }
    } catch (e) { /* ポーリング失敗は次回に任せる */ }
  }, 5000);
}
function stopPolling() {
  if (pollingTimer) { clearInterval(pollingTimer); pollingTimer = null; }
}

/* ---------- コメント ---------- */
function renderComments() {
  const v = currentVersion(); if (!v) return;
  const filter = $("commentFilter").value;
  const list = $("commentList"); list.innerHTML = "";
  const sorted = [...v.comments].sort((a, b) => a.time - b.time || a.number - b.number);
  const visible = sorted.filter((c) =>
    filter === "all" ? true : filter === "open" ? OPEN_STATUSES.includes(c.status) : c.status === filter);
  $("commentCount").textContent = "（全" + v.comments.length + "件・未対応" +
    v.comments.filter((c) => c.status === "未対応").length + "件）";
  if (!visible.length) {
    list.innerHTML = '<p class="hint">表示するコメントがありません。動画をクリックするか、Cキーで今の時刻にコメントできます。</p>';
  }
  for (const c of visible) {
    const resolved = RESOLVED_STATUSES.includes(c.status);
    const author = c.authorName || "あなた";
    const el = document.createElement("article");
    el.className = "comment " + (resolved ? "done" : "open") +
      (c.id === activeCommentId ? " active" : "") +
      (c.id === selectedCommentId ? " selected" : "");
    el.dataset.commentId = c.id;
    el.innerHTML =
      '<div class="comment-top">' +
        '<span class="comment-author">' + avatarHtml(author, c.authorRole, true) +
          "<span>" + esc(author) + "</span>" +
          (c.createdAt ? '<span class="comment-when">' + esc(relTime(c.createdAt)) + "</span>" : "") +
        "</span>" +
        '<span class="comment-num">#' + c.number + "</span>" +
        '<button type="button" class="comment-time" title="この時刻へ移動">' + fmtTime(c.time) + "</button>" +
        (c.pin ? '<span class="badge">ピン 横' + Math.round(c.pin.x) + "%・縦" + Math.round(c.pin.y) + "%</span>" : "") +
        (resolved ? '<span class="resolved-badge">解決済み</span>' : "") +
      "</div>" +
      '<p class="comment-text">' + esc(c.text) + "</p>" +
      (c.replies.length ? '<div class="replies">' + c.replies.map((r) =>
        '<div class="reply"><div class="reply-head">' +
          avatarHtml(r.authorName || "あなた", r.authorRole, true) +
          "<span>" + esc(r.authorName || "あなた") + "</span>" +
          (r.createdAt ? '<span class="comment-when">' + esc(relTime(r.createdAt)) + "</span>" : "") +
        "</div><p>" + esc(r.text) + "</p></div>").join("") + "</div>" : "") +
      (canEdit()
        ? '<form class="reply-form"><input type="text" placeholder="返信を書く" aria-label="返信">' +
          '<button class="btn btn-ghost btn-small" type="submit">返信</button></form>'
        : "") +
      '<div class="comment-actions">' +
        (canEdit()
          ? '<select aria-label="ステータス">' +
            COMMENT_STATUSES.map((s) => '<option' + (s === c.status ? " selected" : "") + ">" + s + "</option>").join("") +
            "</select>" +
            (resolved
              ? '<button type="button" class="btn btn-ghost" data-act="reopen">再オープン</button>'
              : '<button type="button" class="btn btn-ghost" data-act="resolve">解決済みにする</button>')
          : '<span class="badge">' + esc(c.status) + "</span>") +
        '<button type="button" class="btn btn-ghost" data-act="image">LINE用画像</button>' +
        (canManage() ? '<button type="button" class="btn btn-ghost btn-danger" data-act="delete">削除</button>' : "") +
      "</div>";

    el.addEventListener("click", (e) => {
      if (e.target.closest("button,select,input,textarea,a,form")) return;
      seekTo(c.time);
      selectComment(c.id, false);
    });
    el.querySelector(".comment-time").addEventListener("click", () => {
      seekTo(c.time);
      selectComment(c.id, false);
    });
    const statusSelect = el.querySelector("select");
    if (statusSelect) statusSelect.addEventListener("change", () => changeCommentStatus(c, statusSelect.value));
    const resolveBtn = el.querySelector('[data-act="resolve"]');
    if (resolveBtn) resolveBtn.addEventListener("click", () => changeCommentStatus(c, "修正済み"));
    const reopenBtn = el.querySelector('[data-act="reopen"]');
    if (reopenBtn) reopenBtn.addEventListener("click", () => changeCommentStatus(c, "未対応"));
    const replyForm = el.querySelector(".reply-form");
    if (replyForm) replyForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const input = replyForm.querySelector("input");
      const text = input.value.trim(); if (!text) return;
      try {
        if (REMOTE) {
          await remote.addReply(c.id, text);
          await refreshProjectFromServer({});
        } else {
          c.replies.push({ id: uid(), text, authorName: myName(), authorRole: actor.role, createdAt: Date.now() });
          touch(); await persist();
          renderComments(); renderEditorPackage();
        }
      } catch (err) { apiFail(err); }
    });
    const delBtn = el.querySelector('[data-act="delete"]');
    if (delBtn) delBtn.addEventListener("click", async () => {
      if (!confirm("コメント #" + c.number + " を削除しますか？番号は欠番になります。")) return;
      try {
        if (REMOTE) {
          await remote.deleteComment(c.id);
          await refreshProjectFromServer({});
        } else {
          v.comments = v.comments.filter((x) => x.id !== c.id);
          touch(); await persist();
          renderComments(); renderMarkers(); renderVersionTabs(); renderEditorPackage(); updatePinDots();
        }
        toast("コメントを削除しました");
      } catch (err) { apiFail(err); }
    });
    el.querySelector('[data-act="image"]').addEventListener("click", () => exportCommentImage(c));
    list.appendChild(el);
  }
}
async function changeCommentStatus(c, status) {
  try {
    if (REMOTE) {
      await remote.patchCommentStatus(c.id, status);
      await refreshProjectFromServer({});
    } else {
      c.status = status; c.updatedAt = Date.now();
      touch(); await persist();
      renderComments(); renderMarkers(); renderVersionTabs(); renderEditorPackage(); updatePinDots();
      const p = currentProject(), v = currentVersion();
      if (p && v) $("currentVersionLabel").textContent =
        "現在の版：" + v.name + "（全" + p.versions.length + "版・未対応" + openCount(v) + "件）";
    }
  } catch (err) { apiFail(err); renderComments(); }
}

/* ---------- 外注パッケージ / 返信取り込み ---------- */
function buildEditorPackage() {
  const p = currentProject(), v = currentVersion();
  if (!p || !v) return "";
  const open = [...v.comments].filter((c) => OPEN_STATUSES.includes(c.status))
    .sort((a, b) => a.number - b.number);
  const lines = [];
  lines.push(p.name + "（" + v.name + "）");
  if (v.sourceType === "url") lines.push("動画：" + v.url);
  else if (v.sourceType === "box") lines.push("動画：Boxの「" + (v.fileName || v.name) + "」（共有リンクから確認してください）");
  else lines.push("動画：ファイル「" + (v.fileName || "") + "」を別途お送りします（添付をご確認ください）");
  lines.push("");
  if (!open.length) lines.push("未対応の修正はありません。");
  for (const c of open) {
    lines.push("#" + c.number + " [" + fmtTime(c.time) + "]" +
      (c.pin ? "（ピン位置：横" + Math.round(c.pin.x) + "%・縦" + Math.round(c.pin.y) + "%）" : "") +
      " " + c.text + "（" + c.status + (c.authorName ? "／" + c.authorName : "") + "）");
    for (const r of c.replies) lines.push("　返信：" + r.text);
  }
  lines.push("");
  lines.push("対応したら、この形で返信してください：");
  lines.push("#番号 対応済み／対応中／質問：内容");
  lines.push("例）#1 対応済み");
  lines.push("　　#2 質問：テロップの色は赤でいいですか");
  lines.push("全部終わったら「全て対応済み」とだけ返してください。");
  return lines.join("\n");
}
function renderEditorPackage() { $("editorPackage").value = buildEditorPackage(); }

async function importReply() {
  const v = currentVersion(); if (!v) return;
  const raw = $("replyImport").value;
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // まず解釈だけして、変更操作のリストにする（共同編集版ではAPIを順に呼ぶ）
  const ops = []; const unreadable = [];
  for (const line of lines) {
    if (/^(全て|すべて|全部).*(対応済み|完了)/.test(line)) {
      for (const c of v.comments) if (OPEN_STATUSES.includes(c.status)) ops.push({ type: "status", c, status: "修正済み" });
      continue;
    }
    const m = line.match(/^#?\s*(\d+)\s*[：:]?\s*(.*)$/);
    if (!m) { unreadable.push(line); continue; }
    const c = v.comments.find((x) => x.number === Number(m[1]));
    if (!c) { unreadable.push(line); continue; }
    const rest = m[2];
    if (/^(対応済み|修正済み|完了|済み)/.test(rest)) ops.push({ type: "status", c, status: "修正済み" });
    else if (/^対応中/.test(rest)) ops.push({ type: "status", c, status: "対応中" });
    else if (/^確認OK/i.test(rest)) ops.push({ type: "status", c, status: "確認OK" });
    else if (/^質問/.test(rest)) {
      const q = rest.replace(/^質問\s*[：:]?\s*/, "");
      ops.push({ type: "reply", c, text: "質問：" + q });
      if (c.status === "未対応") ops.push({ type: "status", c, status: "対応中" });
    } else if (rest) ops.push({ type: "reply", c, text: rest });
    else unreadable.push(line);
  }
  let updated = 0;
  try {
    for (const op of ops) {
      if (REMOTE) {
        if (op.type === "status") await remote.patchCommentStatus(op.c.id, op.status);
        else await remote.addReply(op.c.id, op.text);
      } else {
        if (op.type === "status") { op.c.status = op.status; op.c.updatedAt = Date.now(); }
        else op.c.replies.push({ id: uid(), text: op.text, authorName: myName(), authorRole: actor.role, createdAt: Date.now() });
      }
      updated++;
    }
    if (REMOTE && updated) await refreshProjectFromServer({});
    else {
      touch(); await persist();
      renderComments(); renderMarkers(); renderVersionTabs(); renderEditorPackage(); updatePinDots();
    }
  } catch (err) { apiFail(err); }
  $("importReplyResult").textContent = updated + "件を反映しました。" +
    (unreadable.length ? "読み取れなかった行：" + unreadable.join(" / ") : "");
  if (updated) $("replyImport").value = "";
}

/* ---------- LINE用指摘画像 ---------- */
function wrapText(ctx, text, maxWidth) {
  const lines = [];
  for (const para of String(text).split("\n")) {
    let line = "";
    for (const ch of para) {
      if (ctx.measureText(line + ch).width > maxWidth && line) { lines.push(line); line = ch; }
      else line += ch;
    }
    lines.push(line);
  }
  return lines;
}
async function captureFrameCanvas(comment) {
  // 戻り値 {canvas, substitute:boolean, reason}
  const W = 1080;
  const canCapture = player && player.kind === "video" && player.el && player.el.videoWidth;
  if (canCapture) {
    const el = player.el;
    const wasPaused = el.paused, prevTime = el.currentTime;
    try {
      el.pause();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout")), 6000);
        const onSeeked = () => { clearTimeout(timer); el.removeEventListener("seeked", onSeeked); resolve(); };
        el.addEventListener("seeked", onSeeked);
        el.currentTime = Math.min(comment.time, Math.max(0, (el.duration || comment.time) - 0.05));
        if (Math.abs(el.currentTime - comment.time) < 0.05 && el.readyState >= 2) {
          clearTimeout(timer); el.removeEventListener("seeked", onSeeked); resolve();
        }
      });
      const H = Math.round(W * el.videoHeight / el.videoWidth);
      const canvas = document.createElement("canvas");
      canvas.width = W; canvas.height = H;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(el, 0, 0, W, H);
      ctx.getImageData(0, 0, 1, 1); // CORSで汚染されていたら例外（Boxプレビュー等）
      el.currentTime = prevTime;
      if (!wasPaused) el.play().catch(() => {});
      return { canvas, substitute: false };
    } catch (e) {
      try { el.currentTime = prevTime; } catch (err) {}
      return { canvas: substituteCanvas(W, comment), substitute: true,
        reason: "動画フレームを切り出せなかったため（別ドメイン動画の制限など）、代替図で作成しました。" };
    }
  }
  return { canvas: substituteCanvas(W, comment), substitute: true,
    reason: "埋め込み動画（YouTube / Vimeo / Googleドライブ / Box）はフレームを切り出せないため、代替図で作成しました。" };
}
function substituteCanvas(W, comment) {
  const H = Math.round(W * 9 / 16);
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#22303d"; ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "rgba(255,255,255,.25)"; ctx.lineWidth = 2;
  for (let i = 1; i < 3; i++) {
    ctx.beginPath(); ctx.moveTo(W * i / 3, 0); ctx.lineTo(W * i / 3, H); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, H * i / 3); ctx.lineTo(W, H * i / 3); ctx.stroke();
  }
  ctx.fillStyle = "#fff"; ctx.font = "bold 44px sans-serif"; ctx.textAlign = "center";
  ctx.fillText("代替図（実際の画面ではありません）", W / 2, 70);
  ctx.font = "36px sans-serif";
  ctx.fillText(fmtTime(comment.time) + " の位置" +
    (comment.pin ? "／ピン 横" + Math.round(comment.pin.x) + "%・縦" + Math.round(comment.pin.y) + "%" : ""),
    W / 2, H - 40);
  return canvas;
}
function drawPin(ctx, x, y, number) {
  ctx.save();
  ctx.beginPath(); ctx.arc(x, y, 46, 0, Math.PI * 2);
  ctx.fillStyle = "#e63946"; ctx.fill();
  ctx.lineWidth = 6; ctx.strokeStyle = "#fff"; ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x - 18, y + 38); ctx.lineTo(x + 18, y + 38); ctx.lineTo(x, y + 78);
  ctx.closePath(); ctx.fillStyle = "#e63946"; ctx.fill();
  ctx.fillStyle = "#fff"; ctx.font = "bold 44px sans-serif";
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.fillText("#" + number, x, y + 2);
  ctx.restore();
}
async function buildCommentImage(comment) {
  const p = currentProject(), v = currentVersion();
  const { canvas: frame, substitute, reason } = await captureFrameCanvas(comment);
  const W = frame.width;
  const measure = document.createElement("canvas").getContext("2d");
  measure.font = "40px sans-serif";
  const textLines = wrapText(measure, comment.text, W - 80);
  const panelH = 150 + textLines.length * 54 + 110;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = frame.height + panelH;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(frame, 0, 0);
  if (comment.pin) drawPin(ctx, W * comment.pin.x / 100, frame.height * comment.pin.y / 100, comment.number);
  const top = frame.height;
  ctx.fillStyle = "#ffffff"; ctx.fillRect(0, top, W, panelH);
  ctx.fillStyle = "#111"; ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
  ctx.font = "bold 46px sans-serif";
  ctx.fillText("#" + comment.number + "　" + fmtTime(comment.time) + "　" + comment.status, 40, top + 66);
  ctx.font = "30px sans-serif"; ctx.fillStyle = "#555";
  ctx.fillText(p.name + "（" + v.name + "）" + (substitute ? "／代替図" : ""), 40, top + 112);
  ctx.font = "40px sans-serif"; ctx.fillStyle = "#111";
  textLines.forEach((line, i) => ctx.fillText(line, 40, top + 178 + i * 54));
  ctx.font = "32px sans-serif"; ctx.fillStyle = "#0a7d99";
  ctx.fillText("返信のしかた：「#" + comment.number + " 対応済み」または「#" + comment.number + " 質問：内容」",
    40, top + panelH - 36);
  return { canvas, substitute, reason };
}
function canvasToBlob(canvas) {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => b ? resolve(b) : reject(new Error("toBlob failed")), "image/png"));
}
async function exportCommentImage(comment) {
  toast("画像を作成しています…");
  try {
    const { canvas, substitute, reason } = await buildCommentImage(comment);
    downloadBlob(await canvasToBlob(canvas), "指摘_" + comment.number + "_" + fmtTime(comment.time).replace(/:/g, "-") + ".png");
    toast(substitute ? reason : "LINE用画像を保存しました。そのままLINEに送れます。");
  } catch (e) {
    toast("画像を作れませんでした。動画を再生してから、もう一度試してください。");
  }
}
async function exportBulkImages() {
  const v = currentVersion(); if (!v) return;
  const targets = [...v.comments].filter((c) => OPEN_STATUSES.includes(c.status))
    .sort((a, b) => a.number - b.number);
  const host = $("bulkResults"); host.innerHTML = "";
  if (!targets.length) { host.innerHTML = '<p class="hint">未対応・対応中のコメントがありません。</p>'; return; }
  toast("まとめて画像を作成しています…");
  const images = [];
  let anySubstitute = false;
  for (const c of targets) {
    const { canvas, substitute } = await buildCommentImage(c);
    if (substitute) anySubstitute = true;
    images.push(canvas);
  }
  const groups = []; let group = [], groupH = 0;
  for (const img of images) {
    if (group.length && (group.length >= 6 || groupH + img.height > 9000)) {
      groups.push(group); group = []; groupH = 0;
    }
    group.push(img); groupH += img.height + 16;
  }
  if (group.length) groups.push(group);
  let idx = 0;
  for (const g of groups) {
    idx++;
    const W = g[0].width;
    const H = g.reduce((a, c) => a + c.height + 16, -16);
    const canvas = document.createElement("canvas");
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ddd"; ctx.fillRect(0, 0, W, H);
    let y = 0;
    for (const img of g) { ctx.drawImage(img, 0, y); y += img.height + 16; }
    const blob = await canvasToBlob(canvas);
    const url = URL.createObjectURL(blob);
    const wrap = document.createElement("div");
    wrap.innerHTML = '<img alt="指摘画像まとめ ' + idx + '" src="' + url + '">' +
      '<div class="row"><a class="btn btn-primary" download="指摘まとめ_' + idx + '.png" href="' + url +
      '">まとめ画像 ' + idx + " / " + groups.length + " を保存</a></div>";
    host.appendChild(wrap);
  }
  toast(groups.length + "枚のまとめ画像を作りました。" +
    (anySubstitute ? "埋め込み動画のため代替図を含みます。" : "保存してLINEに送れます。"));
}

/* ---------- モーダル ---------- */
function openModal(id) { $(id).hidden = false; }
function closeModal(id) { $(id).hidden = true; }
function closeAllModals() {
  for (const id of ["shareModal", "helpModal"]) closeModal(id);
  // nameModal はゲストの入口なのでEscでは閉じない（名前変更時のみ閉じられる）
  if (actor.name) closeModal("nameModal");
}

/* ---------- 共有リンク（共同編集・オーナー） ---------- */
async function openShareModal() {
  openModal("shareModal");
  $("newShareLinkWrap").hidden = true;
  $("copyShareResult").textContent = "";
  await refreshShareLinkList();
}
async function refreshShareLinkList() {
  const p = currentProject(); if (!p) return;
  const status = $("shareListStatus");
  const list = $("shareLinkList");
  status.textContent = "読み込んでいます…";
  list.innerHTML = "";
  try {
    const data = await remote.listShareLinks(p.id);
    const links = data.shareLinks || [];
    status.textContent = links.length ? "" : "まだ共有リンクはありません。";
    for (const link of links) {
      const li = document.createElement("li");
      const roleLabel = link.role === "view" ? "閲覧のみ" : "編集可";
      const expiry = link.expiresAt
        ? "有効期限 " + new Date(link.expiresAt).toLocaleDateString("ja-JP")
        : "無期限";
      const created = link.createdAt ? relTime(link.createdAt) + "に発行" : "";
      li.innerHTML = '<span class="badge' + (link.role === "view" ? "" : " done") + '">' + roleLabel + "</span>" +
        '<span class="meta">' + esc(expiry) + (created ? "・" + esc(created) : "") + "</span>" +
        '<button type="button" class="btn btn-ghost btn-small btn-danger">無効化</button>';
      li.querySelector("button").addEventListener("click", async () => {
        if (!confirm("この共有リンクを無効化しますか？リンクを開いている人はアクセスできなくなります。")) return;
        try {
          await remote.deleteShareLink(p.id, link.id);
          toast("共有リンクを無効化しました");
          await refreshShareLinkList();
        } catch (e) { apiFail(e); }
      });
      list.appendChild(li);
    }
  } catch (e) {
    status.textContent = window.friendlyApiError(e);
  }
}
async function createShareLink() {
  const p = currentProject(); if (!p) return;
  const role = $("shareRole").value;
  const days = $("shareExpiry").value ? Number($("shareExpiry").value) : undefined;
  const btn = $("createShareLinkBtn");
  btn.disabled = true;
  try {
    const data = await remote.createShareLink(p.id, role, days);
    const token = data.token || (data.shareLink && data.shareLink.token);
    if (!token) throw new Error("token missing");
    const url = location.origin + location.pathname + "#share=" + encodeURIComponent(token);
    $("newShareLink").value = url;
    $("newShareLinkWrap").hidden = false;
    $("newShareLink").select();
    await refreshShareLinkList();
  } catch (e) { apiFail(e); }
  finally { btn.disabled = false; }
}

/* ---------- Boxピッカー（共同編集・オーナー） ---------- */
let boxCrumbs = [{ id: "0", name: "すべてのファイル" }];
let boxNextMarker = null;
let boxSearchMode = false;
function renderBoxBreadcrumb() {
  const nav = $("boxBreadcrumb");
  nav.innerHTML = "";
  boxCrumbs.forEach((crumb, i) => {
    if (i > 0) {
      const sep = document.createElement("span");
      sep.className = "sep"; sep.textContent = "›";
      nav.appendChild(sep);
    }
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = crumb.name;
    b.addEventListener("click", () => {
      boxCrumbs = boxCrumbs.slice(0, i + 1);
      boxSearchMode = false;
      loadBoxFolder();
    });
    nav.appendChild(b);
  });
  if (boxSearchMode) {
    const sep = document.createElement("span");
    sep.className = "sep"; sep.textContent = "› 検索結果";
    nav.appendChild(sep);
  }
}
function boxEntryRow(entry) {
  const li = document.createElement("li");
  const isFolder = entry.type === "folder";
  const selectable = isFolder || entry.isVideo;
  if (!selectable) li.className = "disabled";
  const icon = isFolder ? "フォルダ" : entry.isVideo ? "動画" : (entry.extension || "ファイル").toUpperCase().slice(0, 4);
  const meta = [
    entry.size ? fmtSize(entry.size) : "",
    entry.modifiedAt ? relTime(entry.modifiedAt) : "",
  ].filter(Boolean).join("・");
  li.innerHTML =
    '<button type="button" class="entry-main">' +
      '<span class="entry-icon' + (entry.isVideo ? " video" : "") + '">' + esc(icon) + "</span>" +
      '<span class="entry-name">' + esc(entry.name) + "</span>" +
    "</button>" +
    (meta ? '<span class="entry-meta">' + esc(meta) + "</span>" : "") +
    (isFolder ? '<span class="entry-meta">›</span>' : entry.isVideo ? '<span class="badge done">この動画を使う</span>' : "");
  const btn = li.querySelector("button");
  if (!selectable) btn.disabled = true;
  btn.addEventListener("click", async () => {
    if (isFolder) {
      boxCrumbs.push({ id: String(entry.id), name: entry.name });
      boxSearchMode = false;
      await loadBoxFolder();
    } else if (entry.isVideo) {
      await addBoxVersionFromPicker(entry);
    }
  });
  return li;
}
function boxPickerError(err) {
  const status = $("boxPickerStatus");
  status.textContent = window.friendlyApiError(err);
  if (err && err.code === "box_reauth_required") {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn btn-primary btn-small";
    b.textContent = "Boxに再ログイン";
    b.style.marginLeft = ".6rem";
    b.addEventListener("click", () => { location.href = remote.loginUrl(); });
    status.appendChild(b);
  }
}
async function loadBoxFolder(append) {
  renderBoxBreadcrumb();
  const status = $("boxPickerStatus");
  const list = $("boxEntries");
  if (!append) { list.innerHTML = ""; boxNextMarker = null; }
  status.textContent = "読み込んでいます…";
  $("boxLoadMoreBtn").hidden = true;
  try {
    const folder = boxCrumbs[boxCrumbs.length - 1];
    const data = await remote.boxFolderItems(folder.id, append ? boxNextMarker : undefined);
    const entries = [...(data.entries || [])].sort((a, b) =>
      (a.type === "folder" ? 0 : 1) - (b.type === "folder" ? 0 : 1) ||
      String(a.name).localeCompare(String(b.name), "ja"));
    for (const entry of entries) list.appendChild(boxEntryRow(entry));
    boxNextMarker = data.nextMarker || null;
    $("boxLoadMoreBtn").hidden = !boxNextMarker;
    status.textContent = list.children.length ? "" : "このフォルダにはファイルがありません。";
  } catch (e) { boxPickerError(e); }
}
async function searchBox(q) {
  boxSearchMode = true;
  renderBoxBreadcrumb();
  const status = $("boxPickerStatus");
  const list = $("boxEntries");
  list.innerHTML = "";
  $("boxLoadMoreBtn").hidden = true;
  status.textContent = "検索しています…";
  try {
    const data = await remote.boxSearch(q);
    const entries = data.entries || [];
    for (const entry of entries) list.appendChild(boxEntryRow(entry));
    status.textContent = entries.length ? entries.length + "件見つかりました。" : "見つかりませんでした。";
  } catch (e) { boxPickerError(e); }
}
async function addBoxVersionFromPicker(entry) {
  const p = currentProject(); if (!p) return;
  const name = $("versionName").value.trim() ||
    entry.name.replace(/\.[^.]+$/, "") || ("版" + (p.versions.length + 1));
  $("boxPickerStatus").textContent = "登録しています…";
  try {
    await remote.addBoxVersion(p.id, name, String(entry.id));
    await finishAddVersion(name);
  } catch (e) { boxPickerError(e); }
}
async function finishAddVersion(name) {
  $("addVersionPanel").hidden = true;
  $("versionName").value = ""; $("versionUrl").value = "";
  $("versionFile").value = ""; $("versionFileInfo").textContent = "";
  $("uploadProgressWrap").hidden = true;
  if (REMOTE) {
    await refreshProjectFromServer({ remount: true });
    const p = currentProject();
    if (p && p.versions.length) {
      currentVersionId = p.versions[p.versions.length - 1].id;
      await renderReview({ remount: true });
    }
  }
  toast("版「" + name + "」を追加しました");
}

/* ---------- 版の追加 ---------- */
function switchSourceTab(tab) {
  document.querySelectorAll("[data-source-tab]").forEach((b) =>
    b.classList.toggle("active", b.dataset.sourceTab === tab));
  document.querySelectorAll("[data-source-panel]").forEach((panel) =>
    panel.hidden = panel.dataset.sourcePanel !== tab);
  if (tab === "box" && REMOTE) loadBoxFolder();
}
async function addUrlVersion() {
  const p = currentProject(); if (!p) return;
  const url = $("versionUrl").value.trim();
  if (!url) { toast("動画URLを入れてください"); return; }
  if (!detectSource(url)) { toast("URLの形式を確認してください"); return; }
  const name = $("versionName").value.trim() || ("版" + (p.versions.length + 1));
  try {
    if (REMOTE) {
      await remote.addUrlVersion(p.id, name, url);
    } else {
      p.versions.push({
        id: uid(), name, sourceType: "url", url,
        embedType: (detectSource(url) || {}).embedType,
        fileName: "", fileSize: 0, fileMissing: false,
        nextNumber: 1, comments: [], createdAt: Date.now(),
      });
      touch(); await persist();
      currentVersionId = p.versions[p.versions.length - 1].id;
      await renderReview({ remount: true });
    }
    await finishAddVersion(name);
  } catch (e) { apiFail(e); }
}
async function addFileVersion() {
  const p = currentProject(); if (!p) return;
  const file = $("versionFile").files[0];
  if (!file) { toast("動画ファイルを選んでください"); return; }
  const name = $("versionName").value.trim() || ("版" + (p.versions.length + 1));
  const btn = $("addFileVersionBtn");
  btn.disabled = true;
  try {
    if (REMOTE) {
      // Boxへ直接アップロードしてから版として登録
      $("uploadProgressWrap").hidden = false;
      const uploaded = await remote.uploadToBox(file, (percent, label) => {
        $("uploadProgressFill").style.width = percent + "%";
        $("uploadProgressLabel").textContent = label + " " + percent + "%";
      });
      $("uploadProgressLabel").textContent = "版として登録しています…";
      await remote.addBoxVersion(p.id, name, uploaded.fileId);
    } else {
      const v = {
        id: uid(), name, sourceType: "file", url: "", embedType: "video",
        fileName: file.name, fileSize: file.size, mime: file.type, fileMissing: false,
        nextNumber: 1, comments: [], createdAt: Date.now(),
      };
      try { await LocalAdapter.putFile(v.id, file); }
      catch (err) {
        toast("ファイルを保存できませんでした。容量が大きい可能性があります。URL登録をお試しください。");
        return;
      }
      p.versions.push(v); touch(); await persist();
      currentVersionId = v.id;
      await renderReview({ remount: true });
    }
    await finishAddVersion(name);
  } catch (e) {
    apiFail(e);
    $("uploadProgressLabel").textContent = window.friendlyApiError(e);
  } finally { btn.disabled = false; }
}

/* ---------- モバイルタブ ---------- */
function syncMobileTabs() {
  const tab = document.body.dataset.mobileTab || "comments";
  document.querySelectorAll("[data-mobile-tab]").forEach((b) =>
    b.classList.toggle("active", b.dataset.mobileTab === tab));
}

/* ---------- イベント ---------- */
function bindEvents() {
  $("brandBtn").addEventListener("click", showList);
  $("backBtn").addEventListener("click", showList);
  $("helpBtn").addEventListener("click", () => openModal("helpModal"));
  $("loginBtn").addEventListener("click", () => { location.href = remote.loginUrl(); });
  document.querySelectorAll("[data-close-modal]").forEach((b) =>
    b.addEventListener("click", closeAllModals));
  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop && backdrop.id !== "nameModal") backdrop.hidden = true;
      else if (e.target === backdrop && actor.name) backdrop.hidden = true;
    });
  });

  $("searchInput").addEventListener("input", renderList);
  $("projectFilter").addEventListener("change", renderList);
  $("newProjectBtn").addEventListener("click", () => {
    $("newProjectForm").hidden = false; $("newProjectName").focus();
  });
  $("cancelNewProject").addEventListener("click", () => { $("newProjectForm").hidden = true; });
  $("newProjectForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("newProjectName").value.trim(); if (!name) return;
    try {
      let p;
      if (REMOTE) {
        const data = await remote.createProject(name);
        p = normalizeProject(data.project || { id: data.id, name, versions: [] });
        if (!p.id) { // 念のため一覧を取り直す
          const list = await remote.listProjects();
          projects = (list.projects || []).map(normalizeProject);
          p = projects.find((x) => x.name === name);
        } else projects.unshift(p);
      } else {
        p = { id: uid(), name, status: "進行中", createdAt: Date.now(), updatedAt: Date.now(), versions: [] };
        projects.unshift(p);
        await persist();
      }
      $("newProjectForm").hidden = true; $("newProjectName").value = "";
      if (p) {
        await openProject(p.id);
        $("addVersionPanel").hidden = false;
      }
    } catch (err) { apiFail(err); }
  });
  $("importFile").addEventListener("change", async (e) => {
    if (e.target.files[0]) await importProjectFile(e.target.files[0]);
    e.target.value = "";
  });
  $("projectStatus").addEventListener("change", async (e) => {
    const p = currentProject(); if (!p) return;
    try {
      if (REMOTE) {
        await remote.patchProject(p.id, { status: e.target.value });
        await refreshProjectFromServer({});
      } else {
        p.status = e.target.value; touch(); await persist();
      }
      toast("状態を更新しました");
    } catch (err) { apiFail(err); }
  });
  $("shareBtn").addEventListener("click", openShareModal);
  $("createShareLinkBtn").addEventListener("click", createShareLink);
  $("copyShareLinkBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("newShareLink").value);
      $("copyShareResult").textContent = "コピーしました。相手に送ってください。";
    } catch (e) {
      $("newShareLink").select();
      document.execCommand("copy");
      $("copyShareResult").textContent = "コピーしました。";
    }
  });

  $("toggleAddVersion").addEventListener("click", () => {
    $("addVersionPanel").hidden = !$("addVersionPanel").hidden;
  });
  $("cancelAddVersion").addEventListener("click", () => { $("addVersionPanel").hidden = true; });
  document.querySelectorAll("[data-source-tab]").forEach((b) =>
    b.addEventListener("click", () => switchSourceTab(b.dataset.sourceTab)));
  $("addUrlVersionBtn").addEventListener("click", addUrlVersion);
  $("addFileVersionBtn").addEventListener("click", addFileVersion);
  $("versionFile").addEventListener("change", (e) => {
    const f = e.target.files[0];
    $("versionFileInfo").textContent = f
      ? f.name + "（" + fmtSize(f.size) + "）" +
        (!REMOTE && f.size > 200 * 1024 * 1024
          ? " — 200MBを超えています。ブラウザに保存できない場合があるため、URL登録がおすすめです。"
          : REMOTE && f.size >= 20 * 1024 * 1024 ? " — 分割アップロードでBoxへ送ります。" : "")
      : "";
  });
  $("boxSearchForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const q = $("boxSearchInput").value.trim();
    if (q) searchBox(q);
    else { boxSearchMode = false; loadBoxFolder(); }
  });
  $("boxLoadMoreBtn").addEventListener("click", () => loadBoxFolder(true));
  $("boxEmbedFallbackBtn").addEventListener("click", openBoxEmbedFallback);

  document.querySelectorAll("[data-mobile-tab]").forEach((b) =>
    b.addEventListener("click", () => {
      document.body.dataset.mobileTab = b.dataset.mobileTab;
      syncMobileTabs();
    }));

  $("playBtn").addEventListener("click", togglePlay);
  $("back5Btn").addEventListener("click", () => seekTo(currentTimeSec - 5));
  $("fwd5Btn").addEventListener("click", () => seekTo(currentTimeSec + 5));
  $("frameBackBtn").addEventListener("click", () => seekTo(currentTimeSec - 1 / 30));
  $("frameFwdBtn").addEventListener("click", () => seekTo(currentTimeSec + 1 / 30));
  $("speedSelect").addEventListener("change", (e) => {
    if (player && player.kind === "video" && player.el) player.el.playbackRate = Number(e.target.value);
    else toast("速度変更はファイル／直リンク／Box再生で使えます");
  });
  $("fullscreenBtn").addEventListener("click", () => {
    const wrap = $("playerWrap");
    if (document.fullscreenElement) document.exitFullscreen();
    else if (wrap.requestFullscreen) wrap.requestFullscreen();
  });
  $("commentHereBtn").addEventListener("click", () => setCommentTime(currentTimeSec, true));
  $("seekBar").addEventListener("input", (e) => {
    if (durationSec > 0) seekTo((Number(e.target.value) / 1000) * durationSec);
  });
  $("seekBar").addEventListener("change", () => {
    // シークバーをクリック／ドラッグしたら、その時刻がコメント時刻になる
    setCommentTime(currentTimeSec, false);
  });

  /* 動画クリックでその時刻にコメント（ネイティブ再生のみ。
     下部のコントロールバー付近のクリックは通常操作として扱う） */
  $("playerWrap").addEventListener("click", (e) => {
    if (pinMode) return;
    if (!player || player.kind !== "video" || !player.el) return;
    if (e.target.closest(".pin-dot")) return;
    const rect = $("playerWrap").getBoundingClientRect();
    if (e.clientY > rect.bottom - 52) return; // コントロールバー
    if (!canEdit()) return;
    try { player.el.pause(); } catch (err) {}
    setCommentTime(player.el.currentTime || currentTimeSec, true);
  });

  $("pinModeBtn").addEventListener("click", () => setPinMode(!pinMode));
  $("clearPinBtn").addEventListener("click", () => { pendingPin = null; updatePinUI(); });
  $("pinOverlay").addEventListener("click", (e) => {
    const rect = $("playerWrap").getBoundingClientRect();
    pendingPin = {
      x: Math.min(100, Math.max(0, (e.clientX - rect.left) / rect.width * 100)),
      y: Math.min(100, Math.max(0, (e.clientY - rect.top) / rect.height * 100)),
    };
    setPinMode(false); updatePinUI();
    setCommentTime(currentTimeSec, true);
  });
  $("timeChip").addEventListener("click", () => {
    $("timeChip").hidden = true;
    const input = $("commentTime");
    input.hidden = false;
    input.value = fmtTime(commentTimeSec);
    input.focus(); input.select();
  });
  const commitTimeInput = () => {
    const parsed = parseTime($("commentTime").value);
    if (parsed !== null) commentTimeSec = parsed;
    $("commentTime").hidden = true;
    $("timeChip").hidden = false;
    updateTimeChip();
  };
  $("commentTime").addEventListener("blur", commitTimeInput);
  $("commentTime").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); commitTimeInput(); $("commentText").focus(); }
  });

  $("commentForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const p = currentProject(), v = currentVersion();
    if (!p || !v) return;
    const text = $("commentText").value.trim(); if (!text) return;
    const btn = $("commentSubmitBtn");
    btn.disabled = true;
    try {
      if (REMOTE) {
        await remote.addComment(p.id, v.id, {
          time: commentTimeSec,
          pin: pendingPin ? { ...pendingPin } : null,
          text,
        });
        $("commentText").value = ""; pendingPin = null; updatePinUI();
        await refreshProjectFromServer({});
      } else {
        v.comments.push({
          id: uid(), number: v.nextNumber++, time: commentTimeSec,
          pin: pendingPin ? { ...pendingPin } : null,
          text, status: "未対応", authorName: myName(), authorRole: actor.role,
          replies: [], createdAt: Date.now(), updatedAt: Date.now(),
        });
        touch(); await persist();
        $("commentText").value = ""; pendingPin = null; updatePinUI();
        renderComments(); renderMarkers(); renderVersionTabs(); renderEditorPackage(); updatePinDots();
      }
      toast(fmtTime(commentTimeSec) + " にコメントしました");
    } catch (err) { apiFail(err); }
    finally { btn.disabled = false; }
  });
  $("commentFilter").addEventListener("change", renderComments);
  $("followPlayback").addEventListener("change", () => {});

  $("exportJsonBtn").addEventListener("click", () => {
    const p = currentProject(); if (p) exportProject(p);
  });
  $("bulkImageBtn").addEventListener("click", exportBulkImages);
  $("copyPackageBtn").addEventListener("click", async () => {
    const text = $("editorPackage").value;
    try {
      await navigator.clipboard.writeText(text);
      $("copyResult").textContent = "コピーしました。SlackやLINEに貼れます。";
    } catch (e) {
      $("editorPackage").select();
      document.execCommand("copy");
      $("copyResult").textContent = "コピーしました。";
    }
  });
  $("importReplyBtn").addEventListener("click", importReply);

  $("nameForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("displayNameInput").value.trim();
    if (!name) return;
    localStorage.setItem(NAME_KEY, name);
    actor.name = name;
    remote.setGuest(SHARE_TOKEN, name);
    closeModal("nameModal");
    renderHeader();
    if (!currentProjectId) await loadGuestProject();
    else await renderReview({});
  });

  document.addEventListener("keydown", onKeydown);
}
function isTypingTarget(el) {
  return el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" ||
    el.tagName === "SELECT" || el.isContentEditable);
}
function onKeydown(e) {
  if (e.key === "Escape") {
    if (pinMode) { setPinMode(false); return; }
    closeAllModals();
    return;
  }
  if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (!$("shareModal").hidden || !$("helpModal").hidden || !$("nameModal").hidden) return;
  const inReview = !$("reviewView").hidden && currentVersion();
  switch (e.key) {
    case " ":
    case "k":
    case "K":
      if (!inReview) return;
      if (e.target.tagName === "BUTTON") return; // ボタンのSpace操作を邪魔しない
      e.preventDefault();
      togglePlay();
      break;
    case "ArrowLeft":
      if (!inReview) return;
      e.preventDefault(); seekTo(currentTimeSec - 5);
      break;
    case "ArrowRight":
      if (!inReview) return;
      e.preventDefault(); seekTo(currentTimeSec + 5);
      break;
    case "j":
    case "J":
      if (!inReview) return;
      seekTo(currentTimeSec - 10);
      break;
    case "l":
    case "L":
      if (!inReview) return;
      seekTo(currentTimeSec + 10);
      break;
    case "c":
    case "C":
      if (!inReview || !canEdit()) return;
      e.preventDefault();
      setCommentTime(currentTimeSec, true);
      break;
    case "?":
      e.preventDefault();
      openModal("helpModal");
      break;
  }
}

/* ---------- ゲスト（共有リンク） ---------- */
function openNameModal(isChange) {
  $("displayNameInput").value = actor.name || localStorage.getItem(NAME_KEY) || "";
  $("nameError").textContent = "";
  openModal("nameModal");
  setTimeout(() => $("displayNameInput").focus(), 50);
  void isChange;
}
async function loadGuestProject() {
  try {
    const data = await remote.shareProject();
    const p = normalizeProject(data.project);
    projects = [p];
    if (data.actor) actor = { role: data.actor.role, name: data.actor.name || actor.name };
    currentProjectId = p.id;
    currentVersionId = p.versions.length ? p.versions[p.versions.length - 1].id : null;
    renderHeader();
    showView("review");
    await renderReview({ remount: true });
    startPolling();
  } catch (e) {
    showView("login");
    $("loginBtn").hidden = true;
    $("loginError").textContent = window.friendlyApiError(e) +
      " リンクが正しいか、発行者に確認してください。";
  }
}

/* ---------- 初期化 ---------- */
(async function init() {
  document.body.dataset.mobileTab = "comments";
  applyModeChrome();
  bindEvents();
  syncMobileTabs();

  if (!REMOTE) {
    actor = { role: "demo", name: "あなた" };
    renderHeader();
    projects = (await LocalAdapter.loadProjects()).map(normalizeProject);
    showView("list");
    renderList();
    return;
  }

  if (IS_GUEST) {
    const storedName = localStorage.getItem(NAME_KEY) || "";
    actor = { role: "edit", name: storedName };
    remote.setGuest(SHARE_TOKEN, storedName);
    renderHeader();
    if (!storedName) {
      showView("login");
      $("loginBtn").hidden = true;
      openNameModal(false);
    } else {
      await loadGuestProject();
    }
    return;
  }

  // オーナー: ログイン戻り（?login=ok）をURLから消す
  if (/[?&]login=ok/.test(location.search)) {
    history.replaceState(null, "", location.pathname + location.hash);
  }
  try {
    const me = await remote.me();
    if (!me.authenticated) throw new window.ApiError(401, "unauthorized", "ログインが必要です。");
    ownerInfo = me.owner || { name: "オーナー" };
    actor = { role: "owner", name: ownerInfo.name || "オーナー" };
    renderHeader();
    const data = await remote.listProjects();
    projects = (data.projects || []).map(normalizeProject);
    showView("list");
    renderList();
    startPolling();
  } catch (e) {
    ownerInfo = null;
    renderHeader();
    showView("login");
    if (e && e.status && e.status !== 401) {
      $("loginError").textContent = window.friendlyApiError(e);
    }
  }
})();
