"use strict";
/*
 * 小さな増分SHA-1実装（BoxチャンクアップロードのDigestヘッダ用）。
 * SubtleCrypto.digest は一括計算しかできないため、大きなファイルの
 * 全体SHA-1をスライスごとに update() できるようにしている。
 * ブラウザでは window.Sha1、Nodeでは module.exports で使える。
 */
(function (global) {
  function rotl(x, n) { return ((x << n) | (x >>> (32 - n))) | 0; }

  class Sha1 {
    constructor() {
      this._h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
      this._buf = new Uint8Array(64);
      this._bufLen = 0;
      this._total = 0; // バイト数（2^53未満を想定）
      this._w = new Int32Array(80);
    }
    update(data) {
      let bytes;
      if (data instanceof Uint8Array) bytes = data;
      else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
      else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      else if (typeof data === "string") bytes = new TextEncoder().encode(data);
      else throw new TypeError("Sha1.update: unsupported data type");
      this._total += bytes.length;
      let offset = 0;
      if (this._bufLen > 0) {
        const take = Math.min(64 - this._bufLen, bytes.length);
        this._buf.set(bytes.subarray(0, take), this._bufLen);
        this._bufLen += take;
        offset += take;
        if (this._bufLen === 64) { this._block(this._buf, 0); this._bufLen = 0; }
      }
      while (offset + 64 <= bytes.length) {
        this._block(bytes, offset);
        offset += 64;
      }
      if (offset < bytes.length) {
        this._buf.set(bytes.subarray(offset), 0);
        this._bufLen = bytes.length - offset;
      }
      return this;
    }
    _block(b, off) {
      const w = this._w;
      for (let i = 0; i < 16; i++) {
        w[i] = (b[off + i * 4] << 24) | (b[off + i * 4 + 1] << 16) |
               (b[off + i * 4 + 2] << 8) | b[off + i * 4 + 3];
      }
      for (let i = 16; i < 80; i++) {
        w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      }
      let [a, bb, c, d, e] = this._h;
      for (let i = 0; i < 80; i++) {
        let f, k;
        if (i < 20) { f = (bb & c) | (~bb & d); k = 0x5a827999; }
        else if (i < 40) { f = bb ^ c ^ d; k = 0x6ed9eba1; }
        else if (i < 60) { f = (bb & c) | (bb & d) | (c & d); k = 0x8f1bbcdc; }
        else { f = bb ^ c ^ d; k = 0xca62c1d6; }
        const tmp = (rotl(a, 5) + f + e + k + w[i]) | 0;
        e = d; d = c; c = rotl(bb, 30); bb = a; a = tmp;
      }
      this._h[0] = (this._h[0] + a) | 0;
      this._h[1] = (this._h[1] + bb) | 0;
      this._h[2] = (this._h[2] + c) | 0;
      this._h[3] = (this._h[3] + d) | 0;
      this._h[4] = (this._h[4] + e) | 0;
    }
    digestBytes() {
      // 状態を壊さないようコピーしてパディングする
      const clone = new Sha1();
      clone._h = this._h.slice();
      clone._buf.set(this._buf);
      clone._bufLen = this._bufLen;
      clone._total = this._total;
      const bitLenHi = Math.floor(this._total / 0x20000000); // total*8 の上位32bit
      const bitLenLo = (this._total << 3) >>> 0;
      const padLen = (clone._bufLen < 56 ? 56 : 120) - clone._bufLen;
      const pad = new Uint8Array(padLen + 8);
      pad[0] = 0x80;
      const dv = new DataView(pad.buffer);
      dv.setUint32(padLen, bitLenHi >>> 0);
      dv.setUint32(padLen + 4, bitLenLo);
      clone.update(pad);
      const out = new Uint8Array(20);
      const odv = new DataView(out.buffer);
      for (let i = 0; i < 5; i++) odv.setUint32(i * 4, clone._h[i] >>> 0);
      return out;
    }
    digestHex() {
      return Array.from(this.digestBytes(), (b) => b.toString(16).padStart(2, "0")).join("");
    }
    digestBase64() {
      const bytes = this.digestBytes();
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      if (typeof btoa === "function") return btoa(bin);
      return Buffer.from(bytes).toString("base64"); // Node
    }
  }

  function sha1Hex(data) { return new Sha1().update(data).digestHex(); }
  function sha1Base64(data) { return new Sha1().update(data).digestBase64(); }

  const api = { Sha1, sha1Hex, sha1Base64 };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  global.Sha1 = Sha1;
  global.sha1Hex = sha1Hex;
  global.sha1Base64 = sha1Base64;
})(typeof window !== "undefined" ? window : globalThis);
