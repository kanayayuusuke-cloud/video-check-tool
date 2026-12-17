# アーキテクチャ（共同編集版・Box API連携）

目的：外注さん・クライアントと**同じプロジェクトに共同でコメント**できる本格版。
UI/UXはVimeoのレビュー体験を参考にしたオリジナル実装（ブランディング・素材は使わない）。
すべて無料枠で動く構成にした。

```
[ブラウザ] GitHub Pages（静的フロント: index.html / app.js / remote.js / config.js）
    │  fetch (CORS, Cookie / Bearer)
    ▼
[Cloudflare Worker] API・認証・権限・採番・Boxトークン管理
    │                         │
    ▼                         ▼
[D1 (SQLite)]            [Box API]
プロジェクト/版/コメント    動画ファイル本体（ピッカー/アップロード/プレビュー）
共有リンク/セッション      ダウンスコープトークンでブラウザが直接再生・送信
```

`config.js` の `apiBaseUrl` が空ならデモモード（localStorage / IndexedDBのみ、サーバーなし）。
URLを入れると共同編集モードになる。セットアップは [SETUP.md](SETUP.md)。

## ロールと権限

| ロール | 認証 | できること |
|---|---|---|
| オーナー | Box OAuthログイン（セッションCookie） | 全操作：プロジェクト作成/削除、版追加（Box選択・アップロード・URL）、共有リンク発行/失効、最終承認（確認OK） |
| ゲスト（編集） | 共有リンクのトークン＋表示名 | 閲覧、コメント・返信、ステータス変更（確認OKは不可）、Boxプレビュー再生 |
| ゲスト（閲覧） | 共有リンクのトークン（閲覧用） | 閲覧とプレビュー再生のみ |

- 共有リンクはプロジェクト単位、32バイト乱数トークン。DBにはSHA-256ハッシュのみ保存。
  有効期限・失効に対応。URLはハッシュ部分（`#share=...`）に入れるため、
  ページ配信サーバーのログにトークンが残らない。
- コメント番号は版ごとにサーバー側で採番（`versions.next_number`＋一意制約＋競合リトライ）。
  削除しても番号は再利用しない。
- 同期はポーリング（約5秒）。`projects.rev` が変わったときだけプロジェクト全体を返す。

## Box連携の設計判断

### 認証：User Authentication (OAuth 2.0)

- オーナー本人のBoxアカウントでログインする方式。動画はオーナーのBoxに置かれたままになる。
- 認可URLは `https://account.box.com/api/oauth2/authorize`、トークン交換は
  `https://api.box.com/oauth2/token`。アクセストークンは60分、リフレッシュトークンは
  60日・単回使用でローテーションする。
  出典：[Box Authentication](https://developer.box.com/guides/authentication)
- **PKCEについて**：Boxの認可エンドポイントの文書化されたパラメータ
  （response_type / client_id / redirect_uri / state / scope）に `code_challenge` は含まれていないため、
  本実装ではPKCEパラメータを送らない。代わりに、認可コード交換はWorker側で
  client_secretを使って行い（シークレットはブラウザに出ない）、`state` の検証でCSRFを防ぐ。
  出典：[Authorize user](https://developer.box.com/reference/get-authorize)
- リフレッシュトークンはAES-GCMで暗号化してD1に保存（鍵はWorker Secret）。
  同時リフレッシュ競合はWorker内のミューテックスで直列化する。
- ログアウトはセッション破棄のみ。連携解除は `POST /oauth2/revoke` でBox側も失効させる。
  出典：[Revoke a token](https://developer.box.com/guides/authentication/tokens/revoke)

### プレビュー：ダウンスコープトークン＋Content Preview

- ブラウザに長期トークンを渡さない。Workerがトークン交換で
  `scope=base_preview`・対象ファイル限定の短命トークンを発行し、
  Box Content Previewライブラリ（公式CDN、バージョン固定 3.171.0）で再生する。
  ゲストも同じ経路で再生でき、Boxアカウントは不要。
  出典：[Downscope a token](https://cdn04.boxcdn.net/guides/authentication/tokens/downscope)、
  [Content Preview](https://developer.box.com/guides/embed/ui-elements/preview)
- Content Previewはブラウザから直接 `api.box.com` を呼ぶため、
  BoxアプリのCORS許可ドメインにフロントのオリジン登録が必須。
- 再生位置の取得はベストエフォート（プレビュー内の `<video>` 要素を検出して
  timeupdateを読む）。取れない環境では時刻手入力にフォールバックし、UIにも明記する。
  フレーム切り出し（LINE用画像）はCORSで汚染される可能性が高く、
  失敗時は代替図にフォールバックする。
- フォールバックとして `expiring_embed_link`（約1分で失効する埋め込みURL）の
  発行エンドポイントも用意した。
  出典：[Create File Preview](https://developer.box.com/guides/embed/box-view/create-preview)

### アップロード：ブラウザからBoxへ直接（Workerを経由しない）

- Workerが `scope=base_upload`・対象フォルダ限定のダウンスコープトークンを発行し、
  ブラウザが直接Boxへ送る。動画バイトがWorkerを通らないので、
  Workerのリクエストボディ上限（無料枠100MB）やCPU制限に当たらない。
  出典：[Content Uploader / base_upload](https://cdn04.boxcdn.net/guides/embed/ui-elements/uploader)
- 20MB未満：通常アップロード（multipart）。20MB以上：チャンクアップロードセッション
  （`POST /files/upload_sessions` → パートPUT（Digest: sha=base64 SHA-1、Content-Range）
  → commit（全体のSHA-1ダイジェスト））。202（処理中）の場合は再commitでポーリング。
  出典：[Create upload session](https://developer.box.com/guides/uploads/chunked/create-session)、
  [Commit upload session](https://developer.box.com/guides/uploads/chunked/commit-session)
- 全体SHA-1は増分計算する自前実装（`sha1.js`）を使う。WebCryptoのdigestは一括計算しか
  できず、大きいファイルでメモリを圧迫するため。
- ダウンスコープトークンは短命（約60分）。長時間アップロードで401になったら
  トークンを再発行してパートをリトライする。
- 未検証事項：`base_upload` トークンでチャンクセッション系エンドポイントが
  どこまで許可されるかは、実Boxアカウントでの確認が必要（Uploader UI Elementが
  同じスコープで動くことから許可される見込みだが、断定はしない）。

### ピッカー

- Worker経由でフォルダ一覧（`GET /2.0/folders/:id/items`、マーカーページング）と
  検索（`GET /2.0/search`、動画拡張子フィルタ）を返す。ブラウザにオーナーの
  フルトークンは渡らない。

### プラン依存の注意

- Boxの入口プラン（Individual / Personal Pro / Starter等）はAPI利用枠を含まず、
  外部アプリ連携ができない場合がある。Business系プランでは通常利用できる。
  企業テナントでは未公開アプリの有効化に管理者承認が必要な場合がある。
- 動画の容量・1ファイル上限はオーナーのBoxプラン次第。ツール側に独自上限はない。

## Cloudflare無料枠との関係

- Workers無料枠：1日100,000リクエスト、CPU 10ms/リクエスト。
  D1無料枠：読み取り500万行/日、書き込み10万行/日、1DB 500MB。
  超過時は自動課金ではなくエラーで止まる。
  出典：[Cloudflare Workers Free limits](https://devops-daily.com/posts/cloudflare-workers-free-plan-limits-measured)
- ポーリング5秒間隔は1人あたり約720回/時。数人の共同作業では無料枠に十分収まる。
- レート制限（D1固定ウィンドウ）：ゲスト投稿30回/分、共有リンク読み取り120回/分、
  認証開始20回/分（IP単位）。

## セキュリティ

- セッションCookie：HttpOnly / Secure / SameSite=None（PagesとWorkerが別オリジンのため）。
  値はHMAC署名付き、DBにはセッションIDのハッシュのみ保存。
- Cookie認証の変更系リクエストはCSRFトークン（`X-CSRF-Token`）＋Origin検証を必須にした。
- CORSは設定したPagesオリジンのみ許可（credentials付き）。
- 入力検証：名前・本文の長さ、時刻・ピンの範囲、ステータス列挙、URLスキーム。
- 共有トークン・セッション・OAuth stateはすべてハッシュ保存。秘密値はリポジトリに含めない。

## データモデル（D1）

```
owners(id, box_user_id, name, login, box_upload_folder_id, created_at)
box_tokens(owner_id, access_token_enc, refresh_token_enc, access_expires_at, updated_at)
sessions(id_hash, owner_id, csrf_token, expires_at, created_at)
oauth_states(state_hash, expires_at)
projects(id, owner_id, name, status, rev, created_at, updated_at)
versions(id, project_id, name, source_type[url|box], url, embed_type,
         box_file_id, file_name, file_size, next_number, created_at)
comments(id, version_id, number, time_sec, pin_x, pin_y, text, status,
         author_name, author_role, created_at, updated_at)
replies(id, comment_id, text, author_name, author_role, created_at)
share_links(id, project_id, token_hash, role[edit|view], expires_at, revoked_at, created_at)
rate_limits(bucket, window_start, count)
```

## 未検証（実アカウントが必要）

- 実BoxでのOAuthログイン〜同意〜コールバック
- Content Previewの実再生、再生位置取得、フレーム切り出し可否
- `base_upload` トークンでのブラウザ直接チャンクアップロード（CORS含む）
- Cloudflare実デプロイでのCookie（クロスサイト）動作
- BoxプランのAPI可否（利用者のプラン依存）
