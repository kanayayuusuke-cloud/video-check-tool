# セットアップ手順（共同編集版）

動画チェックツールの本格版（外注さんと共同コメント＋Box API連携）を、無料枠で動かすための手順です。
構成は次の3つです。

| 役割 | 使うもの | 費用 |
|---|---|---|
| 画面・コード公開 | GitHub Pages | 無料 |
| コメント保存・共有リンク・Box連携の裏側 | Cloudflare Workers + D1 | 無料枠（カード登録なし） |
| 動画の置き場所 | あなたのBox | 既存プランの範囲 |

アカウント作成と鍵の設定は、あなた自身の手作業が必要です（この手順書のとおりに進めれば完了します）。
**秘密の値（Client Secret、各種シークレット）は、GitHubリポジトリやチャットに絶対に貼らないでください。**
入れる場所は Cloudflare の Secret だけです。

---

## 0. 先に決めるもの

- GitHubユーザー名とリポジトリ名（例：`video-check-tool`）
  → 公開URLは `https://<ユーザー名>.github.io/<リポジトリ名>/`
  → **オリジン**は `https://<ユーザー名>.github.io`（パスなし）。後で何度か使います。
- パソコンに Node.js（LTS版）が入っていること。ターミナルで `node --version` が表示されればOKです。

---

## 1. GitHubに公開する

1. GitHubで新しいリポジトリを作る（Public、READMEは追加しない）。
2. このフォルダの中身をpushする。
3. リポジトリの **Settings → Pages** → Source: **Deploy from a branch**、Branch: `main` / `(root)` → Save。
4. 数分後、`https://<ユーザー名>.github.io/<リポジトリ名>/` で開けることを確認する。
   この時点ではデモ版（ブラウザ内保存）として動きます。

## 2. Cloudflareに裏側（Worker + D1）を作る

1. [Cloudflare](https://dash.cloudflare.com/sign-up) で無料アカウントを作る（カード登録は不要です）。
2. ターミナルでこのリポジトリの `worker/` フォルダに入り、ログインする。

   ```bash
   cd worker
   npx wrangler login
   ```

3. データベース（D1）を作る。

   ```bash
   npx wrangler d1 create video-check
   ```

   表示された `database_id` を `worker/wrangler.toml` の該当箇所に貼る。
4. テーブルを作る。

   ```bash
   npx wrangler d1 execute video-check --remote --file=schema.sql
   ```

5. `worker/wrangler.toml` の `APP_ORIGIN` を、自分のGitHub Pagesのオリジンに書き換える。
   例：`APP_ORIGIN = "https://<ユーザー名>.github.io"`
   ローカル確認もする場合はカンマ区切りで足せます（例：`"https://<ユーザー名>.github.io,http://localhost:8000"`）。
6. シークレットを2つ作って登録する（値は画面に表示されません。自分で控える必要もありません）。

   ```bash
   # セッション署名用（ランダム文字列をそのまま貼る）
   openssl rand -hex 32 | npx wrangler secret put SESSION_SECRET
   # Boxトークン暗号化用（32バイトのbase64）
   openssl rand -base64 32 | npx wrangler secret put TOKEN_ENCRYPTION_KEY
   ```

   `openssl` がない環境では、パスワード生成ツールで作った長いランダム文字列でも構いません
   （暗号化キーは「32バイトをbase64化した44文字」である必要があります。上のコマンドが確実です）。
7. 一度デプロイして、WorkerのURLを控える。

   ```bash
   npx wrangler deploy
   ```

   表示される `https://video-check-api.<あなたのサブドメイン>.workers.dev` が裏側のURLです。
   ブラウザで `<そのURL>/health` を開いて `{"ok":true}` が出ればOKです。
   （Boxの設定がまだなので、ログインはまだできません。次の手順でつなぎます。）

## 3. Boxにアプリを登録する

1. [Box Developer Console](https://app.box.com/developers/console) を開き、**Create New App**。
2. **Custom App** → 認証方式は **User Authentication (OAuth 2.0)** を選ぶ。アプリ名は任意（例：動画チェックツール）。
3. 作成後、**Configuration** タブで次を設定する。
   - **Application Scopes**：「Read and write all files and folders stored in Box」にチェック
     （ファイル一覧・アップロード・プレビュー用トークン発行に必要です）。
   - **OAuth 2.0 Redirect URI**：`https://video-check-api.<あなたのサブドメイン>.workers.dev/auth/box/callback`
     （手順2で控えたWorker URL＋`/auth/box/callback`。一字一句正確に。）
   - **CORS Domains**：GitHub Pagesのオリジン `https://<ユーザー名>.github.io`（末尾の `/` なし）。
     Boxプレビューとブラウザから直接アップロードするために必要です。
     ローカル確認する場合は `http://localhost:8000` も追加できます。
4. 同じ画面の **Client ID** と **Client Secret** を控える（Secretはこの画面以外に貼らない）。
5. 会社のBox（Enterprise）の場合、管理者設定によっては「未公開アプリは無効」になっていることがあります。
   その場合はBox管理者にこのアプリの有効化を依頼してください
   （ログイン時に `unauthorized_client` エラーが出たらこれが原因の可能性が高いです）。

> **プランの注意**：Boxの入口プラン（Individual / Personal Pro / Starter等）では
> API利用枠（API Calls）が含まれず、外部アプリ連携ができない場合があります。
> 大容量のBusiness系プランでは通常利用できますが、最終的には自分のプランで
> ログイン〜ファイル一覧が通るかで確認してください。通らない場合は、
> Box共有リンク登録（デモ版でも使える方式）にフォールバックできます。

## 4. Boxの鍵をWorkerに入れて、画面とつなぐ

1. ターミナル（`worker/` フォルダ）で、BoxのClient ID / SecretをSecretとして登録する。
   コマンド実行後に値を貼り付けてEnter（画面には表示されません）。

   ```bash
   npx wrangler secret put BOX_CLIENT_ID
   npx wrangler secret put BOX_CLIENT_SECRET
   npx wrangler deploy
   ```

2. リポジトリ直下の `config.js` を開き、`apiBaseUrl` にWorkerのURLを入れてpushする。

   ```js
   window.VIDEO_CHECK_CONFIG = {
     apiBaseUrl: "https://video-check-api.<あなたのサブドメイン>.workers.dev",
   };
   ```

   空文字のままだとデモ版として動きます。URLを入れると共同編集版になります。

## 5. 最初のログインと、外注さんの招待

1. 公開ページを開き、「Boxでログイン」を押す → Boxの同意画面で許可する。
   戻ってきて自分の名前が表示されれば成功です。
2. プロジェクトを作り、「＋ 版を追加」から次のどれかで動画を登録する。
   - **Boxから選ぶ**：あなたのBox内のフォルダを辿って動画ファイルを選ぶ
   - **Boxへアップロード**：この端末の動画ファイルを、あなたのBox（「動画チェックツール」フォルダ）へ直接送る
     （大きいファイルは自動で分割アップロード＋進捗表示）
   - **URL登録**：YouTube限定公開 / Vimeo / Googleドライブ / Box共有リンク / mp4直リンク
3. レビュー画面の **共有** ボタンから共有リンクを作る（編集可／閲覧のみ、有効期限を選べます）。
   リンクをコピーしてSlackやLINEで外注さんに送る。
4. 外注さんはリンクを開いて**名前を入れるだけ**（アカウント不要）で、同じ動画にコメントできます。
   コメントは数秒以内にあなたの画面にも反映されます（自動更新）。
5. 共有リンクは後から無効化（失効）できます。期限切れ・失効したリンクは開けなくなります。

---

## 無料枠の上限と、超えたらどうなるか

### Cloudflare（Workers + D1 無料枠）

| 項目 | 無料枠 | 超えたら |
|---|---|---|
| Workerリクエスト | 1日100,000回 | その日はエラー（日本時間 朝9時にリセット）。自動課金にはなりません |
| CPU時間 | 1リクエスト10ms | 重い処理はエラーになる場合があります（本ツールの通常操作は軽量です） |
| D1読み取り | 1日5,000,000行 | その日はクエリがエラー |
| D1書き込み | 1日100,000行 | 同上 |
| D1容量 | 1DBあたり500MB／アカウント5GB | 書き込み不可。古いプロジェクトを消してください |

- コメントの自動更新（ポーリング）は約5秒間隔＝1人あたり1時間720回程度です。
  数人で使う分には無料枠で十分収まります。開きっぱなしのタブが多いと消費が増えます。
- 無料枠を超えても**請求は発生しません**（止まるだけです）。継続的に超えるようなら
  Workers Paid（月$5〜）への移行を検討してください。

### Box

- 動画の容量・1ファイル上限・転送量は、あなたのBoxプランの範囲です。
  ツール側に独自のアップロード上限はありません（分割アップロード対応）。
- API呼び出し回数にもプランごとの上限があります。通常のチェック作業で当たることはまずありません。
- ログイン状態（リフレッシュトークン）は60日間使われないと失効し、再ログインが必要になります。
  普段使いしていれば自動で更新され続けます。

## 安全面のメモ

- Boxの長期トークンはWorker側で暗号化して保存され、ブラウザには渡りません。
  ブラウザに渡るのは「そのファイルのプレビューだけ」「そのフォルダへのアップロードだけ」に
  絞った短命トークンだけです。
- 共有リンクは「知っている人は入れる」方式です。機密性の高い案件は
  閲覧のみリンク＋短い有効期限にし、終わったら失効させてください。
- Box連携を切りたいときは、ツール内の「Box連携を解除」か、
  Boxの **アカウント設定 → アプリ → 認証済みアプリ** からこのアプリを取り消してください。

## うまくいかないとき

| 症状 | 確認すること |
|---|---|
| ログイン後にエラーで戻る | BoxアプリのRedirect URIがWorker URLと一字一句同じか |
| `unauthorized_client` | 会社のBoxで未公開アプリが無効になっていないか（管理者に確認） |
| Boxプレビューが真っ白／403 | BoxアプリのCORS DomainsにPagesオリジン（`/`なし）が入っているか |
| アップロードが始まらない | 同上＋Application Scopesの読み書きチェック |
| コメントが同期しない | `config.js` の `apiBaseUrl` が正しいか、`<Worker URL>/health` が開けるか |
| 同名ファイルでアップロード失敗 | Box内に同名ファイルがあります。名前を変えて再試行してください |
| 60日ぶりに開いたらログインが切れている | 仕様です。再ログインしてください |
