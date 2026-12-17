"use strict";
/*
 * RemoteAdapter: 共同編集バックエンド（Cloudflare Worker + Box API）への接続層。
 * config.js の apiBaseUrl が設定されているときだけ app.js から使われる。
 *
 * 認証:
 *  - オーナー: Cookie（credentials:"include"）+ 変更系リクエストに X-CSRF-Token
 *  - ゲスト（共有リンク）: Authorization: Bearer <token> + X-Display-Name: <URLエンコードした表示名>
 *
 * Boxへのアップロードはブラウザから直接 upload.box.com へ送る
 * （バックエンドが発行する downscoped token = base_upload のみ）。
 */
(function (global) {
  class ApiError extends Error {
    constructor(status, code, message) {
      super(message || code || ("HTTP " + status));
      this.status = status;
      this.code = code || "";
    }
  }

  const ERROR_MESSAGES = {
    box_reauth_required: "Boxとの連携が切れています。もう一度ログインして連携し直してください。",
    unauthorized: "ログインが必要です。",
    forbidden: "この操作をする権限がありません（閲覧のみの共有リンクの可能性があります）。",
    not_found: "見つかりませんでした。削除されたか、リンクの有効期限が切れている可能性があります。",
    share_expired: "この共有リンクは有効期限が切れています。発行者に新しいリンクを依頼してください。",
    name_conflict: "同じ名前のファイルが既にあります。",
    rate_limited: "アクセスが集中しています。少し待ってからもう一度試してください。",
  };
  function friendlyError(err) {
    if (err instanceof ApiError) {
      return ERROR_MESSAGES[err.code] || err.message || ("エラーが発生しました（" + err.status + "）");
    }
    return "通信に失敗しました。ネットワークを確認して、もう一度試してください。";
  }

  class RemoteAdapter {
    constructor(apiBaseUrl) {
      this.base = String(apiBaseUrl || "").replace(/\/+$/, "");
      this.csrfToken = "";
      this.shareToken = "";
      this.displayName = "";
    }
    setGuest(shareToken, displayName) {
      this.shareToken = shareToken || "";
      this.displayName = displayName || "";
    }
    get isGuest() { return !!this.shareToken; }

    async request(path, options) {
      const opts = options || {};
      const method = (opts.method || "GET").toUpperCase();
      const headers = Object.assign({}, opts.headers || {});
      let body;
      if (opts.body !== undefined) {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(opts.body);
      }
      if (this.isGuest) {
        headers["Authorization"] = "Bearer " + this.shareToken;
        if (this.displayName) headers["X-Display-Name"] = encodeURIComponent(this.displayName);
      } else if (method !== "GET" && this.csrfToken) {
        headers["X-CSRF-Token"] = this.csrfToken;
      }
      let res;
      try {
        res = await fetch(this.base + path, {
          method, headers, body,
          credentials: "include",
        });
      } catch (e) {
        throw new ApiError(0, "network", "ネットワークに接続できませんでした。");
      }
      const text = await res.text();
      let data = null;
      if (text) { try { data = JSON.parse(text); } catch (e) { /* JSONでない応答 */ } }
      if (!res.ok) {
        const code = (data && (data.error || data.code)) || "";
        const message = (data && (data.message || data.error)) || ("HTTP " + res.status);
        throw new ApiError(res.status, typeof code === "string" ? code : "", message);
      }
      return data || {};
    }

    /* ----- 認証 ----- */
    loginUrl() { return this.base + "/auth/box/start"; }
    async me() {
      const data = await this.request("/api/me");
      if (data.csrfToken) this.csrfToken = data.csrfToken;
      return data; // {authenticated, owner:{id,name}, csrfToken}
    }
    logout() { return this.request("/auth/logout", { method: "POST", body: {} }); }
    disconnectBox() { return this.request("/auth/box/disconnect", { method: "POST", body: {} }); }

    /* ----- プロジェクト ----- */
    listProjects() { return this.request("/api/projects"); }
    createProject(name) { return this.request("/api/projects", { method: "POST", body: { name } }); }
    getProject(id) { return this.request("/api/projects/" + encodeURIComponent(id)); }
    patchProject(id, patch) {
      return this.request("/api/projects/" + encodeURIComponent(id), { method: "PATCH", body: patch });
    }
    deleteProject(id) {
      return this.request("/api/projects/" + encodeURIComponent(id), { method: "DELETE" });
    }
    changes(id, sinceRev) {
      return this.request("/api/projects/" + encodeURIComponent(id) +
        "/changes?since=" + encodeURIComponent(sinceRev == null ? "" : sinceRev));
    }
    shareProject() { return this.request("/api/share/project"); }

    /* ----- 版 ----- */
    addUrlVersion(projectId, name, url) {
      return this.request("/api/projects/" + encodeURIComponent(projectId) + "/versions",
        { method: "POST", body: { name, sourceType: "url", url } });
    }
    addBoxVersion(projectId, name, boxFileId) {
      return this.request("/api/projects/" + encodeURIComponent(projectId) + "/versions/box",
        { method: "POST", body: { name, boxFileId } });
    }
    previewToken(projectId, versionId) {
      return this.request("/api/projects/" + encodeURIComponent(projectId) +
        "/versions/" + encodeURIComponent(versionId) + "/preview-token");
    }
    embedLink(projectId, versionId) {
      return this.request("/api/projects/" + encodeURIComponent(projectId) +
        "/versions/" + encodeURIComponent(versionId) + "/embed-link");
    }

    /* ----- 共有リンク ----- */
    createShareLink(projectId, role, expiresInDays) {
      const body = { role };
      if (expiresInDays) body.expiresInDays = expiresInDays;
      return this.request("/api/projects/" + encodeURIComponent(projectId) + "/share-links",
        { method: "POST", body });
    }
    listShareLinks(projectId) {
      return this.request("/api/projects/" + encodeURIComponent(projectId) + "/share-links");
    }
    deleteShareLink(projectId, linkId) {
      return this.request("/api/projects/" + encodeURIComponent(projectId) +
        "/share-links/" + encodeURIComponent(linkId), { method: "DELETE" });
    }

    /* ----- コメント ----- */
    addComment(projectId, versionId, payload) {
      return this.request("/api/projects/" + encodeURIComponent(projectId) +
        "/versions/" + encodeURIComponent(versionId) + "/comments",
        { method: "POST", body: payload }); // {time,pin,text}
    }
    patchCommentStatus(commentId, status) {
      return this.request("/api/comments/" + encodeURIComponent(commentId),
        { method: "PATCH", body: { status } });
    }
    deleteComment(commentId) {
      return this.request("/api/comments/" + encodeURIComponent(commentId), { method: "DELETE" });
    }
    addReply(commentId, text) {
      return this.request("/api/comments/" + encodeURIComponent(commentId) + "/replies",
        { method: "POST", body: { text } });
    }

    /* ----- Box ----- */
    boxFolderItems(folderId, marker) {
      let path = "/api/box/folders/" + encodeURIComponent(folderId) + "/items";
      if (marker) path += "?marker=" + encodeURIComponent(marker);
      return this.request(path);
    }
    boxSearch(q) { return this.request("/api/box/search?q=" + encodeURIComponent(q)); }
    uploadToken(folderId) {
      const body = {};
      if (folderId) body.folderId = folderId;
      return this.request("/api/box/upload-token", { method: "POST", body });
    }

    /*
     * ブラウザから直接Boxへアップロードする。
     * 20MB未満: 単体アップロード / 20MB以上: チャンクアップロード（進捗・再試行つき）。
     * 名前衝突(409)はタイムスタンプ付き名前に変えて1回だけ自動再試行する。
     * onProgress(percent, label) を呼ぶ。戻り値 {fileId, name}
     */
    async uploadToBox(file, onProgress) {
      const progress = onProgress || function () {};
      let attemptName = file.name;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (file.size < 20 * 1024 * 1024) {
            return await this._uploadSimple(file, attemptName, progress);
          }
          return await this._uploadChunked(file, attemptName, progress);
        } catch (err) {
          if (err && err.status === 409 && attempt === 0) {
            const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
            const dot = file.name.lastIndexOf(".");
            attemptName = dot > 0
              ? file.name.slice(0, dot) + "_" + stamp + file.name.slice(dot)
              : file.name + "_" + stamp;
            progress(0, "同じ名前のファイルがあるため「" + attemptName + "」として再試行します…");
            continue;
          }
          throw err;
        }
      }
      throw new ApiError(409, "name_conflict", ERROR_MESSAGES.name_conflict);
    }

    _boxError(status, data) {
      const code = status === 409 ? "name_conflict" : "";
      const message = (data && (data.message || data.code)) || ("Boxアップロードに失敗しました（" + status + "）");
      return new ApiError(status, code, message);
    }

    async _uploadSimple(file, name, progress) {
      const tok = await this.uploadToken();
      const form = new FormData();
      form.append("attributes", JSON.stringify({ name, parent: { id: String(tok.folderId) } }));
      form.append("file", file, name);
      progress(0, "Boxへアップロードしています…");
      const data = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", "https://upload.box.com/api/2.0/files/content");
        xhr.setRequestHeader("Authorization", "Bearer " + tok.token);
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) progress(Math.round(e.loaded / e.total * 100), "Boxへアップロードしています…");
        };
        xhr.onload = () => {
          let parsed = null;
          try { parsed = JSON.parse(xhr.responseText); } catch (e) { /* ignore */ }
          if (xhr.status >= 200 && xhr.status < 300) resolve(parsed || {});
          else reject(this._boxError(xhr.status, parsed));
        };
        xhr.onerror = () => reject(new ApiError(0, "network", "Boxへの通信に失敗しました。"));
        xhr.send(form);
      });
      const entry = data.entries && data.entries[0];
      if (!entry || !entry.id) throw new ApiError(0, "", "BoxからファイルIDを受け取れませんでした。");
      progress(100, "アップロード完了");
      return { fileId: String(entry.id), name: entry.name || name };
    }

    async _uploadChunked(file, name, progress) {
      let tok = await this.uploadToken();
      const authHeaders = () => ({ "Authorization": "Bearer " + tok.token });
      const refreshToken = async () => { tok = await this.uploadToken(tok.folderId); };

      // セッション作成
      progress(0, "アップロードを準備しています…");
      let sessionRes = await fetch("https://upload.box.com/api/2.0/files/upload_sessions", {
        method: "POST",
        headers: Object.assign({ "Content-Type": "application/json" }, authHeaders()),
        body: JSON.stringify({ folder_id: String(tok.folderId), file_size: file.size, file_name: name }),
      });
      if (sessionRes.status === 401) {
        await refreshToken();
        sessionRes = await fetch("https://upload.box.com/api/2.0/files/upload_sessions", {
          method: "POST",
          headers: Object.assign({ "Content-Type": "application/json" }, authHeaders()),
          body: JSON.stringify({ folder_id: String(tok.folderId), file_size: file.size, file_name: name }),
        });
      }
      const session = await sessionRes.json().catch(() => null);
      if (!sessionRes.ok || !session) throw this._boxError(sessionRes.status, session);
      const partSize = session.part_size;
      const totalParts = session.total_parts;
      const endpoints = session.session_endpoints || {};

      const wholeSha = new global.Sha1();
      const parts = [];
      let uploadedBytes = 0;
      for (let i = 0; i < totalParts; i++) {
        const start = i * partSize;
        const end = Math.min(file.size, start + partSize);
        const buf = await file.slice(start, end).arrayBuffer();
        wholeSha.update(new Uint8Array(buf)); // 再試行で二重に数えないよう1回だけ
        const partDigest = global.sha1Base64(new Uint8Array(buf));
        let partObj = null;
        let lastErr = null;
        for (let attempt = 0; attempt < 3 && !partObj; attempt++) {
          try {
            const res = await fetch(endpoints.upload_part, {
              method: "PUT",
              headers: Object.assign({
                "Content-Type": "application/octet-stream",
                "Content-Range": "bytes " + start + "-" + (end - 1) + "/" + file.size,
                "Digest": "sha=" + partDigest,
              }, authHeaders()),
              body: buf,
            });
            if (res.status === 401 && attempt < 2) { await refreshToken(); continue; }
            const data = await res.json().catch(() => null);
            if (!res.ok) throw this._boxError(res.status, data);
            partObj = (data && data.part) || data;
          } catch (err) {
            lastErr = err;
            if (attempt < 2) await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          }
        }
        if (!partObj) throw lastErr || new ApiError(0, "", "パートのアップロードに失敗しました。");
        parts.push(partObj);
        uploadedBytes = end;
        progress(Math.round(uploadedBytes / file.size * 100),
          "Boxへアップロードしています…（" + (i + 1) + "/" + totalParts + "）");
      }

      // コミット（202=処理中の間、最大約2分まで再コミット）
      progress(100, "Box側でファイルを確定しています…");
      const commitDigest = wholeSha.digestBase64();
      const deadline = Date.now() + 2 * 60 * 1000;
      for (;;) {
        const res = await fetch(endpoints.commit, {
          method: "POST",
          headers: Object.assign({
            "Content-Type": "application/json",
            "Digest": "sha=" + commitDigest,
          }, authHeaders()),
          body: JSON.stringify({ parts }),
        });
        if (res.status === 401 && Date.now() < deadline) { await refreshToken(); continue; }
        const data = await res.json().catch(() => null);
        if (res.status === 202) {
          if (Date.now() > deadline) {
            throw new ApiError(202, "", "Box側の処理が長引いています。しばらくしてからBoxのフォルダを確認してください。");
          }
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }
        if (!res.ok) throw this._boxError(res.status, data);
        const entry = (data && data.entries && data.entries[0]) || data;
        if (!entry || !entry.id) throw new ApiError(0, "", "BoxからファイルIDを受け取れませんでした。");
        return { fileId: String(entry.id), name: entry.name || name };
      }
    }
  }

  global.RemoteAdapter = RemoteAdapter;
  global.ApiError = ApiError;
  global.friendlyApiError = friendlyError;
})(typeof window !== "undefined" ? window : globalThis);
