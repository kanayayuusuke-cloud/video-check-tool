"use strict";
/*
 * 接続設定。
 * apiBaseUrl が空文字 "" のとき: デモ版（データはこのブラウザ内に保存、オフライン動作）。
 * 共同編集バックエンド（Cloudflare Worker 等）をデプロイしたら、そのURLを入れてください。
 * 例: apiBaseUrl: "https://video-check.example.workers.dev"
 * ※ ここに秘密情報（トークン等）は書かないでください。認証はCookie／共有リンクで行います。
 */
window.VIDEO_CHECK_CONFIG = {
  apiBaseUrl: "https://video-check-worker.kanayayuusuke.workers.dev",
};
