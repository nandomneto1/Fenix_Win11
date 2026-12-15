/* IA Brain V1 — browser storage adapter.
 *
 * Provides window.brain.call(command, payload) for the ordinary browser edition
 * (Edge / Chrome) when neither the native WebView2 bridge nor window.chrome.webview
 * exists. Two storage backends share one command layer that mirrors src/vault.cpp:
 *
 *   - Sample vault: seeded from window.BrainDemoFiles (relative path -> text) and
 *     persisted in IndexedDB (fallback: localStorage, then memory only).
 *   - Folder vault: a local folder opened with showDirectoryPicker() (File System
 *     Access API). The handle is remembered in IndexedDB so access can be restored.
 *
 * Trash (.trash/IA Brain V1/<token>/path), history (.ia-brain/history/<sha>/<id>),
 * revisions (SHA-256 of the raw bytes) and exports use the same layout as the
 * desktop host, so a folder can move between the two editions.
 * No network requests are made. Load this script before app.js.
 */
(function (global) {
  "use strict";

  /* ------------------------------------------------------------------ *
   * Constants and small helpers
   * ------------------------------------------------------------------ */
  const MAX_NOTE = 32 * 1024 * 1024;
  const MAX_IMAGE = 8 * 1024 * 1024;
  const MAX_ATTACH_FOLDER = 256 * 1024 * 1024;
  const MAX_ATTACH_DEMO = 20 * 1024 * 1024;
  const MAX_GRAPH_TEXT = 256 * 1024 * 1024;
  const TRASH_PREFIX = ".trash/IA Brain V1/";
  const REDIRECTS = ".ia-brain/redirects.json";
  const MAX_SOURCE = 1024 * 1024;
  const restrictedTopic = s => /bad[\s_-]*usb|keystroke[\s_-]injection|jammer|jamming|radio[\s_-]interference|electromagnetic[\s_-]pulse|(?:^|[^\p{L}\d])emp(?:$|[^\p{L}\d])/iu.test(String(s));
  const MAX_HTML = 48 * 1024 * 1024;
  const SOURCE_TYPES = new Set([".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".cs", ".rs", ".go", ".swift", ".kt", ".java", ".py", ".js",
    ".jsx", ".mjs", ".ts", ".tsx", ".rb", ".php", ".lua", ".txt", ".json", ".yaml", ".yml", ".toml", ".css", ".html"]);
  const HISTORY_KEEP = 20;
  const RESCAN_MS = 1500;
  const DEMO_NAME = "Sample vault";
  const DEMO_ROOT = "browser-demo:" + DEMO_NAME;
  const IMAGE_TYPES = { ".jpg": "jpeg", ".jpeg": "jpeg", ".png": "png", ".gif": "gif", ".webp": "webp", ".bmp": "bmp" };
  const OPEN_TYPES = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
    ".bmp": "image/bmp", ".pdf": "application/pdf", ".txt": "text/plain;charset=utf-8", ".mp3": "audio/mpeg",
    ".wav": "audio/wav", ".mp4": "video/mp4", ".ogg": "audio/ogg", ".webm": "video/webm", ".m4a": "audio/mp4",
    ".flac": "audio/flac",
  };
  const BUILTIN_SAMPLE = {
    "Welcome.md":
      "---\ntags: [guide]\n---\n# Welcome to your vault\n\nThis sample vault lives in this browser. Edit this page or follow [[Second note]].\n\nChoose **Open vault** to work on a folder of Markdown files on this computer.\n\n#guide\n",
    "Second note.md": "# Second note\n\nLinks back to [[Welcome]].\n",
  };

  class BrainError extends Error {}
  const fail = (message) => { throw new BrainError(message); };
  const lower = (s) => String(s).toLowerCase();
  const enc = new TextEncoder();
  const utf8 = (s) => enc.encode(s);
  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const parentOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);
  function stemOf(p) {
    const f = baseName(p);
    if (f === "." || f === "..") return f;
    const i = f.lastIndexOf(".");
    return i <= 0 ? f : f.slice(0, i);
  }
  function extOf(p) {
    const f = baseName(p);
    const i = f.lastIndexOf(".");
    return i <= 0 ? "" : lower(f.slice(i));
  }
  const trim = (s) => s.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  function unquote(s) {
    s = trim(s);
    if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0]) return s.slice(1, -1);
    return s;
  }
  const isNote = (p) => { const e = extOf(p); return e === ".md" || e === ".markdown"; };
  const isEditable = (p) => isNote(p) || extOf(p) === ".canvas" || extOf(p) === ".base";

  /* ---------------------------- path rules --------------------------- */
  function excluded(part) {
    const s = lower(part);
    return !s || s[0] === "." || s === "graphify-out" || s === "node_modules" || s === "$recycle.bin" ||
      s === "system volume information" || s.endsWith(".crswap");
  }
  function reservedName(part) {
    const s = lower(part.split(".")[0]);
    if (["con", "prn", "aux", "nul", "conin$", "conout$"].includes(s)) return true;
    if (!(s.startsWith("com") || s.startsWith("lpt"))) return false;
    const suffix = s.slice(3);
    return /^[0-9]$/.test(suffix) || suffix === "¹" || suffix === "²" || suffix === "³";
  }
  function badPart(part) {
    return !part || part === "." || part === ".." || part.endsWith(" ") || part.endsWith(".") || reservedName(part) ||
      /[<>:"|?*\u0000-\u001f]/.test(part) || part.length > 255;
  }
  function splitChecked(s, message) {
    if (typeof s !== "string") fail(message);
    s = s.replace(/\\/g, "/");
    if (!s || s[0] === "/" || s.endsWith("/") || s.includes("//")) fail("Use a relative vault path.");
    if (LONE_SURROGATE.test(s)) fail("The note or path contains invalid UTF-8.");
    if (s.length > 1024) fail("This vault path is too long.");
    return s;
  }
  /** User-facing path: same rules as normalize_path() in vault.cpp. */
  function normalizePath(s) {
    s = splitChecked(s, "Use a relative vault path.");
    for (const part of s.split("/"))
      if (excluded(part) || badPart(part)) fail("The file name contains a reserved character or folder.");
    return s;
  }
  /** Internal path (history, trash, graph files): dot folders allowed, traversal never. */
  function internalPath(s) {
    s = splitChecked(s, "Use a relative vault path.");
    for (const part of s.split("/")) if (badPart(part)) fail("The file name contains a reserved character or folder.");
    return s;
  }
  function lexNormal(p) {
    const out = [];
    for (const part of p.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") { if (out.length && out[out.length - 1] !== "..") out.pop(); else out.push(".."); }
      else out.push(part);
    }
    return out.join("/");
  }

  /* ----------------------------- text rules -------------------------- */
  const fatalDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  function decodeText(bytes) {
    if (bytes.length > MAX_NOTE) fail("This note exceeds the 32 MiB editing limit.");
    if (bytes.indexOf(0) !== -1) fail("This file contains binary data.");
    try { return fatalDecoder.decode(bytes); } catch { fail("This file needs UTF-8 encoding."); }
  }
  function validateText(text) {
    if (typeof text !== "string") fail("Expected a text value for content.");
    if (LONE_SURROGATE.test(text)) fail("The note or path contains invalid UTF-8.");
    if (text.includes("\u0000")) fail("This file contains binary data.");
    const bytes = utf8(text);
    if (bytes.length > MAX_NOTE) fail("This note exceeds the 32 MiB editing limit.");
    return bytes;
  }
  const withoutBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
  /** Preserve the original BOM and CRLF style, like encode_edit() in vault.cpp. */
  function encodeEdit(incoming, original) {
    validateText(incoming);
    const crlf = original.includes("\r\n");
    const lf = /(^|[^\r])\n/.test(original);
    let out = original.charCodeAt(0) === 0xfeff ? "﻿" : "";
    const first = incoming.charCodeAt(0) === 0xfeff ? 1 : 0;
    const parts = [];
    for (let i = first; i < incoming.length; i++) {
      const c = incoming[i];
      if (c === "\n" && crlf && !lf && (i === first || incoming[i - 1] !== "\r")) parts.push("\r");
      parts.push(c);
    }
    out += parts.join("");
    validateText(out);
    return out;
  }
  function validateDocument(p, content) {
    if (extOf(p) !== ".canvas") return;
    let parsed;
    try { parsed = JSON.parse(content); } catch { parsed = null; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.nodes) || !Array.isArray(parsed.edges))
      fail("A canvas needs valid JSON with nodes and edges arrays.");
  }

  /* ------------------------------ SHA-256 ---------------------------- */
  const K256 = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
    0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
    0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
    0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  function sha256Fallback(bytes) {
    const len = bytes.length, total = ((len + 9 + 63) >> 6) << 6;
    const buf = new Uint8Array(total);
    buf.set(bytes);
    buf[len] = 0x80;
    const view = new DataView(buf.buffer);
    view.setUint32(total - 8, Math.floor(len / 0x20000000));
    view.setUint32(total - 4, (len << 3) >>> 0);
    const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const w = new Uint32Array(64);
    const rot = (x, n) => (x >>> n) | (x << (32 - n));
    for (let off = 0; off < total; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
      for (let i = 16; i < 64; i++) {
        const s0 = rot(w[i - 15], 7) ^ rot(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rot(w[i - 2], 17) ^ rot(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let [a, b, c, d, e, f, g, hh] = h;
      for (let i = 0; i < 64; i++) {
        const t1 = (hh + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i]) >>> 0;
        const t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
        hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
    }
    const out = new Uint8Array(32), dv = new DataView(out.buffer);
    h.forEach((x, i) => dv.setUint32(i * 4, x));
    return out;
  }
  const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  async function sha256(data) {
    const bytes = typeof data === "string" ? utf8(data) : data;
    const subtle = global.crypto && global.crypto.subtle;
    if (subtle) {
      try { return hex(new Uint8Array(await subtle.digest("SHA-256", bytes))); } catch { /* fall back */ }
    }
    return hex(sha256Fallback(bytes));
  }
  function randomToken() {
    const b = new Uint8Array(12);
    if (global.crypto && global.crypto.getRandomValues) global.crypto.getRandomValues(b);
    else fail("Cannot allocate a unique recovery name.");
    return hex(b);
  }
  function base64(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function unbase64(s) {
    const bin = atob(s), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /* ------------------------ browser error mapping -------------------- */
  function friendly(e, what) {
    if (e instanceof BrainError) return e;
    const name = e && e.name;
    if (name === "QuotaExceededError")
      return new BrainError("Browser storage is full, so this change was not saved. Free space for this site; your draft stays in the editor.");
    if (name === "NotAllowedError" || name === "SecurityError")
      return new BrainError("The browser no longer allows access to this folder. Choose Open vault and grant edit access again.");
    if (name === "NoModificationAllowedError")
      return new BrainError("The file is locked by another program or browser tab. Try again in a moment.");
    if (name === "NotFoundError") return new BrainError((what || "The file") + " is missing. Refresh the vault.");
    if (name === "TypeMismatchError") return new BrainError("A folder and a file with the same name are in the way.");
    if (name === "InvalidModificationError" || name === "InvalidStateError")
      return new BrainError("The file changed while it was being written. Reopen it and try again.");
    return new BrainError((what ? what + ": " : "") + String((e && e.message) || e));
  }

  /* ------------------------------------------------------------------ *
   * Persistence (sample vault records and remembered folder handles)
   * ------------------------------------------------------------------ */
  function idbRequest(req) {
    return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
  }
  class IdbKV {
    constructor(db) { this.db = db; this.kind = "indexeddb"; }
    static open(factory, name = "ia-brain-browser-v1") {
      return new Promise((resolve, reject) => {
        let req;
        try { req = factory.open(name, 1); } catch (e) { reject(e); return; }
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("entries")) db.createObjectStore("entries", { keyPath: "k" });
          if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
        };
        req.onsuccess = () => resolve(new IdbKV(req.result));
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new BrainError("Close other AI Brain tabs that are upgrading browser storage."));
      });
    }
    range(prefix) { return IDBKeyRange.bound(prefix, prefix + "￿"); }
    async get(key) { return idbRequest(this.db.transaction("entries").objectStore("entries").get(key)); }
    async keys(prefix) { return idbRequest(this.db.transaction("entries").objectStore("entries").getAllKeys(this.range(prefix))); }
    async all(prefix) { return idbRequest(this.db.transaction("entries").objectStore("entries").getAll(this.range(prefix))); }
    tx(ops, meta) {
      return new Promise((resolve, reject) => {
        const t = this.db.transaction(meta ? ["entries", "meta"] : ["entries"], "readwrite");
        const store = t.objectStore("entries");
        for (const op of ops) op.put ? store.put(op.put) : store.delete(op.del);
        if (meta) for (const [k, v] of Object.entries(meta)) t.objectStore("meta").put(v, k);
        t.oncomplete = () => resolve();
        t.onabort = t.onerror = () => reject(t.error || new DOMException("Storage transaction failed", "AbortError"));
      });
    }
    async metaGet(key) { return idbRequest(this.db.transaction("meta").objectStore("meta").get(key)); }
    metaSet(key, value) {
      return new Promise((resolve, reject) => {
        const t = this.db.transaction("meta", "readwrite");
        value === undefined ? t.objectStore("meta").delete(key) : t.objectStore("meta").put(value, key);
        t.oncomplete = () => resolve();
        t.onabort = t.onerror = () => reject(t.error);
      });
    }
  }
  /** localStorage fallback: binary data stored as base64, multi-key changes rolled back on failure. */
  class LocalKV {
    constructor(ls, prefix = "ia-brain-store-v1/") { this.ls = ls; this.p = prefix; this.kind = "localstorage"; }
    pack(rec) { return JSON.stringify({ ...rec, data: rec.data ? base64(rec.data) : null }); }
    unpack(s) { if (!s) return undefined; const r = JSON.parse(s); r.data = r.data ? unbase64(r.data) : null; return r; }
    async get(key) { return this.unpack(this.ls.getItem(this.p + key)); }
    async keys(prefix) {
      const out = [];
      for (let i = 0; i < this.ls.length; i++) {
        const k = this.ls.key(i);
        if (k && k.startsWith(this.p + prefix)) out.push(k.slice(this.p.length));
      }
      return out.sort();
    }
    async all(prefix) { return Promise.all((await this.keys(prefix)).map((k) => this.get(k))); }
    async tx(ops, meta) {
      const undo = [];
      try {
        for (const op of ops) {
          const key = this.p + (op.put ? op.put.k : op.del);
          undo.push([key, this.ls.getItem(key)]);
          op.put ? this.ls.setItem(key, this.pack(op.put)) : this.ls.removeItem(key);
        }
        if (meta) for (const [k, v] of Object.entries(meta)) await this.metaSet(k, v);
      } catch (e) {
        for (const [key, old] of undo.reverse()) {
          try { old === null ? this.ls.removeItem(key) : this.ls.setItem(key, old); } catch { /* best effort */ }
        }
        throw e;
      }
    }
    async metaGet(key) { const s = this.ls.getItem(this.p + "meta/" + key); return s ? JSON.parse(s) : undefined; }
    async metaSet(key, value) {
      if (key === "folders") return; // folder handles cannot be serialized outside IndexedDB
      value === undefined ? this.ls.removeItem(this.p + "meta/" + key) : this.ls.setItem(this.p + "meta/" + key, JSON.stringify(value));
    }
  }
  class MemoryKV {
    constructor() { this.map = new Map(); this.meta = new Map(); this.kind = "memory"; }
    async get(key) { const r = this.map.get(key); return r && { ...r }; }
    async keys(prefix) { return [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort(); }
    async all(prefix) { return (await this.keys(prefix)).map((k) => ({ ...this.map.get(k) })); }
    async tx(ops, meta) {
      for (const op of ops) op.put ? this.map.set(op.put.k, { ...op.put }) : this.map.delete(op.del);
      if (meta) for (const [k, v] of Object.entries(meta)) this.meta.set(k, v);
    }
    async metaGet(key) { return this.meta.get(key); }
    async metaSet(key, value) { value === undefined ? this.meta.delete(key) : this.meta.set(key, value); }
  }

  /* ------------------------------------------------------------------ *
   * Stores. Paths are already validated; every store method takes a
   * vault-relative path string.
   * ------------------------------------------------------------------ */
  /** Records in a KV under "<vault>\n<path>". */
  class KVStore {
    constructor(kv, vault) { this.kv = kv; this.prefix = vault + "\n"; this.kind = "demo"; this.lastTime = 0; }
    key(p) { return this.prefix + p; }
    now() { this.lastTime = Math.max(Date.now(), this.lastTime + 1); return this.lastTime; }
    async allKeys() { return (await this.kv.keys(this.prefix)).map((k) => k.slice(this.prefix.length)); }
    async walk() {
      const files = new Map(), dirs = new Set();
      for (const r of await this.kv.all(this.prefix)) {
        const parts = r.p.split("/");
        if (parts.some(excluded)) continue;
        if (r.kind === "file") files.set(r.p, { size: r.size, mtime: r.mtime });
        else dirs.add(r.p);
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
      }
      return { files, dirs, skipped: 0 };
    }
    async stat(p) {
      const r = await this.kv.get(this.key(p));
      if (r) return r.kind === "file" ? { kind: "file", size: r.size, mtime: r.mtime } : { kind: "dir" };
      return (await this.kv.keys(this.key(p) + "/")).length ? { kind: "dir" } : null;
    }
    async read(p, limit = MAX_NOTE) {
      const r = await this.kv.get(this.key(p));
      if (!r) fail("The file is missing. Refresh the vault.");
      if (r.kind !== "file") fail("Expected a regular file.");
      if (r.size > limit) fail(limit === MAX_NOTE ? "This note exceeds the 32 MiB editing limit." : "This file is too large to open here.");
      return { bytes: ArrayBuffer.isView(r.data) ? r.data : new Uint8Array(r.data), size: r.size, mtime: r.mtime };
    }
    async blob(p, type) { const r = await this.read(p, Infinity); return new Blob([r.bytes], { type }); }
    async parentOps(p) {
      const ops = [], parts = p.split("/");
      for (let i = 1; i < parts.length; i++) {
        const d = parts.slice(0, i).join("/"), r = await this.kv.get(this.key(d));
        if (r && r.kind === "file") fail("A file is in the way of folder " + d + ".");
        if (!r) ops.push({ put: { k: this.key(d), p: d, kind: "dir", data: null, size: 0, mtime: this.now() } });
      }
      return ops;
    }
    fileRec(p, bytes) { return { k: this.key(p), p, kind: "file", data: bytes, size: bytes.length, mtime: this.now() }; }
    async toBytes(data) { return ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(await data.arrayBuffer()); }
    async create(p, data) {
      if (await this.stat(p)) fail("Cannot create the note. Check for an existing file.");
      const bytes = await this.toBytes(data);
      await this.kv.tx([...(await this.parentOps(p)), { put: this.fileRec(p, bytes) }]);
    }
    async replace(p, data, expect) {
      const r = await this.kv.get(this.key(p));
      if (!r || r.kind !== "file") fail("The file is missing. Refresh the vault.");
      if (expect && (r.size !== expect.size || r.mtime !== expect.mtime))
        fail("Conflict: this file changed on disk. Reopen it before saving, moving or deleting.");
      await this.kv.tx([{ put: this.fileRec(p, await this.toBytes(data)) }]);
    }
    async write(p, data) {
      const r = await this.kv.get(this.key(p));
      if (r && r.kind !== "file") fail("A folder is in the way of " + p + ".");
      await this.kv.tx([...(await this.parentOps(p)), { put: this.fileRec(p, await this.toBytes(data)) }]);
    }
    async remove(p) { await this.kv.tx([{ del: this.key(p) }]); }
    async removeDirIfEmpty(p) {
      if ((await this.kv.keys(this.key(p) + "/")).length) return;
      const r = await this.kv.get(this.key(p));
      if (r && r.kind === "dir") await this.kv.tx([{ del: this.key(p) }]);
    }
    async move(from, to, expect) {
      const r = await this.kv.get(this.key(from));
      if (!r || r.kind !== "file") fail("The file is missing. Refresh the vault.");
      if (expect && (r.size !== expect.size || r.mtime !== expect.mtime))
        fail("Conflict: this file changed on disk. Reopen it before saving, moving or deleting.");
      if (await this.stat(to)) fail("Cannot move note. Check for an existing destination.");
      // One storage transaction: the note is either at the old path or the new one.
      await this.kv.tx([...(await this.parentOps(to)), { put: { ...r, k: this.key(to), p: to } }, { del: this.key(from) }]);
    }
    async mkdir(p) {
      if (await this.stat(p)) fail("Cannot create folder. It already exists.");
      await this.kv.tx([...(await this.parentOps(p)), { put: { k: this.key(p), p, kind: "dir", data: null, size: 0, mtime: this.now() } }]);
    }
    async children(p) {
      const seen = new Map(), pre = p ? p + "/" : "";
      for (const k of await this.allKeys()) {
        if (!k.startsWith(pre)) continue;
        const rest = k.slice(pre.length), slash = rest.indexOf("/");
        if (!rest) continue;
        if (slash === -1) { if (!seen.has(rest)) seen.set(rest, null); }
        else seen.set(rest.slice(0, slash), "dir");
      }
      const out = [];
      for (const [name, kind] of seen) {
        const r = kind ? null : await this.kv.get(this.key(pre + name));
        out.push({ name, kind: kind || (r && r.kind === "file" ? "file" : "dir") });
      }
      return out;
    }
  }

  /** A FileSystemDirectoryHandle from showDirectoryPicker() (or OPFS in tests). */
  class FolderStore {
    constructor(handle) { this.root = handle; this.kind = "folder"; }
    async dir(parts, create = false) {
      let d = this.root;
      for (const part of parts) d = await d.getDirectoryHandle(part, { create });
      return d;
    }
    split(p) { const parts = p.split("/"); const name = parts.pop(); return [parts, name]; }
    async fileHandle(p) { const [parts, name] = this.split(p); return (await this.dir(parts)).getFileHandle(name); }
    async stat(p) {
      const [parts, name] = this.split(p);
      let d;
      try { d = await this.dir(parts); } catch (e) { if (e.name === "NotFoundError" || e.name === "TypeMismatchError") return null; throw e; }
      try {
        const f = await (await d.getFileHandle(name)).getFile();
        return { kind: "file", size: f.size, mtime: f.lastModified };
      } catch (e) {
        if (e.name === "NotFoundError") return null;
        if (e.name !== "TypeMismatchError") throw e;
      }
      await d.getDirectoryHandle(name);
      return { kind: "dir" };
    }
    async read(p, limit = MAX_NOTE) {
      const f = await (await this.fileHandle(p)).getFile();
      if (f.size > limit) fail(limit === MAX_NOTE ? "This note exceeds the 32 MiB editing limit." : "This file is too large to open here.");
      return { bytes: new Uint8Array(await f.arrayBuffer()), size: f.size, mtime: f.lastModified };
    }
    async blob(p, type) { const f = await (await this.fileHandle(p)).getFile(); return new Blob([f], { type }); }
    async writeTo(handle, data) {
      const w = await handle.createWritable({ keepExistingData: false });
      try { await w.write(data); await w.close(); } // Chrome publishes the swap file atomically on close()
      catch (e) { try { await w.abort(); } catch { /* already closed */ } throw e; }
    }
    async create(p, data) {
      const [parts, name] = this.split(p);
      if (await this.stat(p)) fail("Cannot create the note. Check for an existing file.");
      const d = await this.dir(parts, true);
      const h = await d.getFileHandle(name, { create: true });
      try { await this.writeTo(h, data); }
      catch (e) { try { await d.removeEntry(name); } catch { /* keep the original error */ } throw e; }
    }
    async replace(p, data, expect) {
      const h = await this.fileHandle(p);
      if (expect) {
        const f = await h.getFile();
        if (f.size !== expect.size || f.lastModified !== expect.mtime)
          fail("Conflict: this file changed on disk. Reopen it before saving, moving or deleting.");
      }
      await this.writeTo(h, data);
    }
    async write(p, data) {
      const [parts, name] = this.split(p);
      const existed = !!(await this.stat(p));
      const d = await this.dir(parts, true), h = await d.getFileHandle(name, { create: true });
      try { await this.writeTo(h, data); }
      catch (e) { if (!existed) { try { await d.removeEntry(name); } catch { /* keep the original error */ } } throw e; }
    }
    async remove(p) { const [parts, name] = this.split(p); await (await this.dir(parts)).removeEntry(name); }
    async removeDirIfEmpty(p) {
      const [parts, name] = this.split(p);
      try { await (await this.dir(parts)).removeEntry(name); } catch { /* not empty or gone */ }
    }
    async sameEntry(a, b) {
      try { return await (await this.fileHandle(a)).isSameEntry(await this.fileHandle(b)); } catch { return false; }
    }
    async mkdir(p) {
      const [parts, name] = this.split(p);
      if (await this.stat(p)) fail("Cannot create folder. It already exists.");
      await (await this.dir(parts, true)).getDirectoryHandle(name, { create: true });
    }
    async children(p) {
      const d = await this.dir(p ? p.split("/") : []), out = [];
      for await (const [name, h] of d.entries()) out.push({ name, kind: h.kind === "directory" ? "dir" : "file" });
      return out;
    }
    async walk() {
      const files = new Map(), dirs = new Set();
      let skipped = 0;
      const visit = async (handle, prefix) => {
        const pending = [];
        let entries;
        try { entries = handle.entries(); } catch { skipped++; return; }
        try {
          for await (const [name, h] of entries) {
            if (excluded(name)) continue;
            const p = prefix ? prefix + "/" + name : name;
            if (h.kind === "directory") { dirs.add(p); pending.push(visit(h, p)); }
            else pending.push(h.getFile().then((f) => files.set(p, { size: f.size, mtime: f.lastModified }), () => { skipped++; }));
            if (pending.length >= 48) await Promise.all(pending.splice(0));
          }
        } catch { skipped++; }
        await Promise.all(pending);
      };
      await visit(this.root, "");
      return { files, dirs, skipped };
    }
  }

  /** IA Brain for Linux: files live on disk and are reached through the GTK host
   * (window.BrainLinuxHost, linux/iabrain/store.py), which refuses links and writes
   * atomically. Same contract as FolderStore. */
  class HostStore {
    constructor(host, root) { this.host = host; this.rootPath = root; this.kind = "folder"; }
    async rpc(method, args) {
      try { return await this.host.rpc("store." + method, { root: this.rootPath, ...args }); }
      catch (e) {
        if (e && (e.name === "NotFoundError" || e.name === "TypeMismatchError")) throw e;
        throw new BrainError((e && e.message) || String(e));
      }
    }
    async walk() {
      const r = await this.rpc("walk", {});
      return { files: new Map(Object.entries(r.files)), dirs: new Set(r.dirs), skipped: r.skipped };
    }
    stat(p) { return this.rpc("stat", { path: p }); }
    readNotes(paths) { return this.rpc("readNotes", { paths }); }
    async read(p, limit = MAX_NOTE) {
      const r = await this.rpc("read", { path: p, limit: limit === Infinity ? -1 : limit });
      return { bytes: unbase64(r.data), size: r.size, mtime: r.mtime };
    }
    async blob(p, type) { const r = await this.read(p, Infinity); return new Blob([r.bytes], { type }); }
    async bytesOf(data) { return ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(await new Response(data).arrayBuffer()); }
    async create(p, data) { await this.rpc("create", { path: p, data: base64(await this.bytesOf(data)) }); }
    async replace(p, data, expect) { await this.rpc("replace", { path: p, data: base64(await this.bytesOf(data)), expect: expect || null }); }
    async write(p, data) { await this.rpc("write", { path: p, data: base64(await this.bytesOf(data)) }); }
    remove(p, expect) { return this.rpc("remove", { path: p, expect }); }
    removeDirIfEmpty(p) { return this.rpc("removeDirIfEmpty", { path: p }); }
    move(from, to, expect) { return this.rpc("move", { from, to, expect: expect || null }); }
    mkdir(p) { return this.rpc("mkdir", { path: p }); }
    children(p) { return this.rpc("children", { path: p || "" }); }
    sameEntry(a, b) { return this.rpc("sameEntry", { a, b }); }
  }

  /** Move with verification and rollback for stores without an atomic move. */
  async function moveFile(store, from, to, expect) {
    if (store.move) return store.move(from, to, expect);
    const src = await store.read(from, MAX_NOTE);
    if (expect && (src.size !== expect.size || src.mtime !== expect.mtime))
      fail("Conflict: this file changed on disk. Reopen it before saving, moving or deleting.");
    const caseOnly = lower(from) === lower(to) && from !== to;
    if (caseOnly && (await store.sameEntry(from, to))) {
      // Case-only rename on a case-insensitive disk: hop through a unique name.
      const hop = parentOf(from) ? parentOf(from) + "/.iabrain-" + randomToken() + ".tmp" : ".iabrain-" + randomToken() + ".tmp";
      await moveFile(store, from, hop);
      try { await moveFile(store, hop, to); }
      catch (e) { try { await moveFile(store, hop, from); } catch { /* left at hop; reported below */ } throw e; }
      return;
    }
    if (await store.stat(to)) fail("Cannot move note. Check for an existing destination.");
    await store.create(to, src.bytes);
    try {
      const copy = await store.read(to, MAX_NOTE);
      if ((await sha256(copy.bytes)) !== (await sha256(src.bytes))) fail("The copy could not be verified.");
      await store.remove(from);
    } catch (e) {
      try { await store.remove(to); } catch { /* the original is still in place */ }
      throw friendly(e, "Cannot move the note; the original was kept");
    }
  }

  /* ------------------------------------------------------------------ *
   * Note parsing and link resolution (port of vault.cpp)
   * ------------------------------------------------------------------ */
  function addValue(list, text) {
    text = unquote(text);
    if (text && !list.includes(text)) list.push(text);
  }
  function yamlValues(list, text, tags) {
    text = trim(text);
    if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
    for (let v of text.split(",")) {
      v = unquote(v);
      if (tags && v.startsWith("#")) v = v.slice(1);
      addValue(list, v);
    }
  }
  const tagChar = (c) => c.charCodeAt(0) >= 128 || /[A-Za-z0-9_\-/]/.test(c);
  function parseLine(n, line) {
    const len = line.length;
    for (let i = 0; i < len;) {
      const c = line[i];
      if (c === "\\") { i += 2; continue; }
      if (c === "`") {
        let end = i;
        while (end < len && line[end] === "`") end++;
        const close = line.indexOf(line.slice(i, end), end);
        i = close === -1 ? end : close + (end - i);
        continue;
      }
      if (line.startsWith("[[", i)) {
        const end = line.indexOf("]]", i + 2);
        if (end !== -1) {
          let target = trim(line.slice(i + 2, end));
          const bar = target.indexOf("|");
          if (bar !== -1) target = target.slice(0, bar);
          if (target) n.links.push({ target, markdown: false });
          i = end + 2;
          continue;
        }
      }
      if (line.startsWith("](", i)) {
        let j = i + 2;
        while (j < len && line[j] === " ") j++;
        const angle = j < len && line[j] === "<";
        const start = j + (angle ? 1 : 0);
        j = start;
        let nesting = 0;
        while (j < len) {
          if (line[j] === "\\" && j + 1 < len) { j += 2; continue; }
          if (angle) { if (line[j] === ">") break; }
          else {
            if (line[j] === ")") { if (!nesting) break; --nesting; }
            if (line[j] === "(") ++nesting;
            if (line[j] === " " || line[j] === "\t") break;
          }
          ++j;
        }
        if (j < len && j > start) {
          const dest = line.slice(start, j);
          if (!dest.includes(":") && !dest.startsWith("//")) n.links.push({ target: dest, markdown: true });
        }
        i = Math.max(j, i + 2);
        continue;
      }
      if (c === "#" && (i === 0 || !tagChar(line[i - 1]))) {
        let j = i + 1, word = false;
        while (j < len && tagChar(line[j])) { word = word || !/[0-9]/.test(line[j]); j++; }
        if (word) addValue(n.tags, line.slice(i + 1, j));
        i = j;
        continue;
      }
      ++i;
    }
  }
  function parseNote(path, raw, revision) {
    const n = { path, title: stemOf(path), revision, tags: [], aliases: [], links: [], folded: "", text: "" };
    const text = withoutBom(raw);
    n.text = text;
    n.folded = lower(text);
    let lineNo = 0, fence = "", fenceCount = 0, header = false, property = "";
    for (const line of text.split("\n")) {
      const s = trim(line);
      if (++lineNo === 1 && s === "---") { header = true; continue; }
      if (header) {
        if (s === "---" || s === "...") { header = false; continue; }
        if (s.startsWith("- ")) {
          if (property === "tags" || property === "tag") yamlValues(n.tags, s.slice(2), true);
          if (property === "aliases" || property === "alias") yamlValues(n.aliases, s.slice(2), false);
          continue;
        }
        const colon = s.indexOf(":");
        if (colon === -1) { property = ""; continue; }
        property = lower(trim(s.slice(0, colon)));
        const value = s.slice(colon + 1);
        if (property === "tags" || property === "tag") yamlValues(n.tags, value, true);
        if (property === "aliases" || property === "alias") yamlValues(n.aliases, value, false);
        if (property === "title" && unquote(value)) n.title = unquote(value);
        continue;
      }
      let run = 0;
      if (s && (s[0] === "`" || s[0] === "~")) while (run < s.length && s[run] === s[0]) run++;
      if (run >= 3 && !fence) { fence = s[0]; fenceCount = run; continue; }
      if (fence) {
        if (run >= fenceCount && s[0] === fence && !trim(s.slice(run))) fence = "";
        continue;
      }
      parseLine(n, line);
    }
    return n;
  }
  const utf8Loose = new TextDecoder("utf-8", { fatal: true });
  function decodeUrl(input) {
    const bytes = [];
    const hexv = (c) => { const v = parseInt(c, 16); return Number.isNaN(v) ? -1 : v; };
    for (let i = 0; i < input.length; i++) {
      if (input[i] === "%" && i + 2 < input.length) {
        const a = hexv(input[i + 1]), b = hexv(input[i + 2]);
        if (a >= 0 && b >= 0) { bytes.push(a * 16 + b); i += 2; continue; }
      }
      const cp = input.codePointAt(i);
      if (cp > 0xffff) i++;
      bytes.push(...utf8(String.fromCodePoint(cp)));
    }
    try { return utf8Loose.decode(new Uint8Array(bytes)); } catch { return null; }
  }
  function resolveLink(idx, origin, link) {
    let target = trim(String(link.target || ""));
    if (!link.markdown && target.includes("|")) target = target.slice(0, target.indexOf("|"));
    if (target.includes("#")) target = target.slice(0, target.indexOf("#"));
    if (!target) return idx.notes.has(origin) ? origin : "";
    if (link.markdown) target = decodeUrl(target);
    if (!target || target.includes(":") || target.includes("\u0000")) return "";
    target = target.replace(/\\/g, "/");
    if (target.startsWith("//")) return "";
    const rooted = target.startsWith("/");
    if (rooted) target = target.slice(1);
    const hasParent = target.includes("/"), sourceDir = parentOf(origin);
    const exact = (candidate) => {
      const key = lower(lexNormal(candidate));
      for (const suffix of ["", ".md", ".markdown"]) {
        const hit = idx.paths.get(key + suffix);
        if (hit) return hit;
      }
      return "";
    };
    if (!rooted && (link.markdown || !hasParent || target.startsWith("."))) {
      const found = exact(sourceDir ? sourceDir + "/" + target : target);
      if (found) return found;
    }
    const found = exact(target);
    if (found) return found;
    if (link.markdown || rooted || hasParent) return "";
    let term = lower(target);
    if (isNote(term)) term = lower(stemOf(target));
    const candidates = idx.names.get(term);
    if (!candidates) return "";
    let best = -1, match = "";
    const from = lower(sourceDir) + "/";
    for (const candidate of candidates) {
      const parent = lower(parentOf(candidate)) + "/";
      let common = 0;
      for (let p = 0; p < from.length && p < parent.length && from[p] === parent[p]; ++p) if (from[p] === "/") ++common;
      if (common > best) { best = common; match = candidate; }
      else if (common === best && candidate !== match) match = "";
    }
    return match;
  }
  function relink(idx) {
    idx.paths = new Map(); idx.names = new Map(); idx.backlinks = new Map(); idx.outgoing = new Map();
    for (const [path, n] of idx.notes) {
      idx.paths.set(lower(path), path);
      const keys = new Set([lower(n.title), lower(stemOf(path)), ...n.aliases.map(lower)]);
      for (const k of keys) { if (!idx.names.has(k)) idx.names.set(k, []); idx.names.get(k).push(path); }
    }
    // Renamed notes (.ia-brain/redirects.json): old paths and names keep resolving, as in vault.cpp.
    const redirects = idx.redirects || new Map(), follow = new Map(), live = new Map(idx.paths), legacy = new Map();
    idx.formerLocations = new Map();
    for (const [from, r] of redirects) follow.set(lower(from), lower(r.to));
    for (const [from, r] of redirects) {
      const old = lower(from);
      if (live.has(old)) continue;
      let next = lower(r.to);
      const visited = new Set([old]);
      while (!live.has(next) && follow.has(next) && !visited.has(next)) { visited.add(next); next = follow.get(next); }
      const target = live.get(next);
      if (!target) continue;
      idx.paths.set(old, target);
      if (!idx.formerLocations.has(target)) idx.formerLocations.set(target, []);
      idx.formerLocations.get(target).push(from);
      for (const name of [lower(stemOf(from)), ...r.aliases.map(lower)]) {
        if (!legacy.has(name)) legacy.set(name, new Set());
        legacy.get(name).add(target);
      }
    }
    for (const [name, set] of legacy) if (!idx.names.has(name)) idx.names.set(name, [...set].sort(byPath));
    for (const [path, n] of idx.notes) {
      const unique = new Set(), destinations = new Set(), out = [];
      for (const l of n.links) {
        const to = resolveLink(idx, path, l), key = l.target + "\u0000" + to;
        if (!unique.has(key)) { unique.add(key); out.push([l.target, to]); }
        if (to && !destinations.has(to)) {
          destinations.add(to);
          if (!idx.backlinks.has(to)) idx.backlinks.set(to, []);
          idx.backlinks.get(to).push(path);
        }
      }
      if (out.length) idx.outgoing.set(path, out);
    }
  }
  const byPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  function excerpt(body, pos) {
    let start = pos < 0 || pos < 55 ? 0 : pos - 55;
    start = Math.min(start, body.length);
    return trim(body.slice(start, start + 180).replace(/[\r\n\t]/g, " "));
  }

  /* ------------------------------------------------------------------ *
   * Vault: index + command layer (mirrors request() in vault.cpp)
   * ------------------------------------------------------------------ */
  class Vault {
    constructor({ store, root, name, kind, lock, host }) {
      Object.assign(this, { store, root, name, kind });
      this.host = host || global;
      this.lockImpl = lock;
      this.checkpoints = new Map();
      this.notes = new Map(); this.files = new Map(); this.folders = new Set();
      this.paths = new Map(); this.names = new Map(); this.backlinks = new Map(); this.outgoing = new Map();
      this.lastScan = 0; this.skipped = 0; this.scanning = null;
      this.redirects = new Map(); this.redirectError = ""; this.formerLocations = new Map();
    }
    info() { return { root: this.root, name: this.name }; }
    async detectCurated() {
      const has=async p=>(await this.store.stat(p))?.kind==="file";
      this.curated=await has("graphify-out/atlas.json") && (await has(".ia-brain/curated-vault-v1") || await has("graphify-out/english-retrieval.sqlite") || await has(".obsidian/plugins/english-vault-rag/manifest.json"));
    }
    allowPath(p) {
      if(this.curated && p && restrictedTopic(p))fail("This path is excluded by the vault rules.");
    }
    /* ---------------------------- redirects -------------------------- */
    async loadRedirects() {
      const fresh = new Map();
      let error = "";
      try {
        const st = await this.store.stat(REDIRECTS);
        if (st) {
          if (st.kind !== "file") fail("Expected a regular file.");
          const rules = JSON.parse(decodeText((await this.store.read(REDIRECTS, MAX_NOTE)).bytes));
          if (!rules || rules.version !== 1 || !Array.isArray(rules.entries)) fail("Unsupported redirect format.");
          for (const e of rules.entries) {
            const from = normalizePath(e.from), to = normalizePath(e.to);
            if (!isNote(from) || !isNote(to)) fail("Expected a note path in the redirect file.");
            if (!Array.isArray(e.aliases) || e.aliases.some((x) => typeof x !== "string")) fail("Expected a list of aliases.");
            if (!fresh.has(from)) fresh.set(from, { to, aliases: e.aliases.slice() });
          }
        }
      } catch (e) { fresh.clear(); error = "Cannot read .ia-brain/redirects.json: " + ((e && e.message) || e); }
      const same = error === this.redirectError && fresh.size === this.redirects.size &&
        [...fresh].every(([k, v]) => { const o = this.redirects.get(k); return o && o.to === v.to && JSON.stringify(o.aliases) === JSON.stringify(v.aliases); });
      this.redirects = fresh; this.redirectError = error;
      return !same;
    }
    async writeRedirects(map) {
      const entries = [...map.keys()].sort(byPath).map((from) => ({ from, to: map.get(from).to, aliases: map.get(from).aliases }));
      const bytes = utf8(JSON.stringify({ version: 1, entries }, null, 2));
      const st = await this.store.stat(REDIRECTS);
      if (st && st.kind !== "file") fail("The redirect file is not a regular file.");
      await this.store.write(REDIRECTS, bytes);
    }
    /* ---------------------------- indexing --------------------------- */
    async rescan(rehash = false) {
      if (this.scanning) return this.scanning;
      this.scanning = (async () => {
        await this.detectCurated();
        let changed = await this.loadRedirects();
        const { files, dirs, skipped } = await this.store.walk();
        let missed = skipped;
        const others = new Map(), seen = new Set();
        const jobs = [];
        for (const [p, info] of files) {
          if(this.curated && restrictedTopic(p)){missed++;continue;}
          if (!isNote(p)) { others.set(p, info.size); continue; }
          seen.add(p);
          const old = this.notes.get(p);
          if (!rehash && old && old.size === info.size && old.mtime === info.mtime) continue;
          jobs.push(p);
        }
        if (this.store.readNotes) {
          for (let i = 0; i < jobs.length;) {
            const rows = await this.store.readNotes(jobs.slice(i, i + 128));
            if (!Array.isArray(rows) || !rows.length) fail("Empty note batch.");
            for (const r of rows) {
              const p = jobs[i++];
              try {
                if (!r) throw new Error("Unreadable note");
                const note = parseNote(p, r.raw, r.revision);
                note.size = r.size; note.mtime = r.mtime;
                this.notes.set(p, note); changed = true;
              } catch { missed++; seen.delete(p); }
            }
          }
        } else for (let i = 0; i < jobs.length; i += 32) {
          await Promise.all(jobs.slice(i, i + 32).map(async (p) => {
            try {
              const r = await this.store.read(p, MAX_NOTE);
              const raw = decodeText(r.bytes);
              const note = parseNote(p, raw, await sha256(r.bytes));
              note.size = r.size; note.mtime = r.mtime;
              this.notes.set(p, note);
              changed = true;
            } catch { missed++; seen.delete(p); }
          }));
        }
        for (const p of [...this.notes.keys()]) if (!seen.has(p)) { this.notes.delete(p); changed = true; }
        this.files = others; this.folders = this.curated ? new Set([...dirs].filter(p=>!restrictedTopic(p))) : dirs; this.skipped = missed;
        if (changed || rehash) relink(this);
        this.lastScan = Date.now();
      })().finally(() => { this.scanning = null; });
      return this.scanning;
    }
    async fresh(force = false) {
      if (force || !this.lastScan || Date.now() - this.lastScan > RESCAN_MS) await this.rescan(force);
    }
    async record(p, raw, bytes, stat) {
      for (let d = parentOf(p); d; d = parentOf(d)) this.folders.add(d);
      if (!isNote(p)) { this.files.set(p, bytes.length); return; }
      const revision = await sha256(bytes), old = this.notes.get(p);
      const st = stat || (await this.store.stat(p).catch(() => null)) || {};
      if (old && old.revision === revision) { old.size = st.size ?? bytes.length; old.mtime = st.mtime; return; }
      const note = parseNote(p, raw, revision);
      note.size = st.size ?? bytes.length; note.mtime = st.mtime;
      this.notes.set(p, note);
      relink(this);
    }
    forget(p) { this.files.delete(p); if (this.notes.delete(p)) relink(this); }
    async readResult(p, raw, bytes, stat) {
      await this.record(p, raw, bytes, stat);
      const result = { path: p, content: withoutBom(raw), links: [], backlinks: [], tags: [] };
      if (!isNote(p)) { result.title = stemOf(p); result.revision = await sha256(bytes); return result; }
      const n = this.notes.get(p);
      result.title = n.title; result.revision = n.revision; result.tags = n.tags.slice();
      for (const [target, to] of this.outgoing.get(p) || []) result.links.push({ target, path: to || null });
      for (const from of this.backlinks.get(p) || []) result.backlinks.push({ path: from, title: this.notes.get(from).title });
      return result;
    }
    listing() {
      const notes = [...this.notes.keys()].sort(byPath).map((p) => { const n = this.notes.get(p); return { path: p, title: n.title, tags: n.tags.slice() }; });
      const files = [...this.files.keys()].sort(byPath).map((p) => ({ path: p, size: this.files.get(p) }));
      const data = { name: this.name, notes, folders: [...this.folders].sort(byPath), files, skipped: this.skipped };
      if (this.redirectError) data.warning = this.redirectError;
      return data;
    }
    graph() {
      const nodes = [], edges = [];
      for (const p of [...this.notes.keys()].sort(byPath)) {
        const n = this.notes.get(p);
        nodes.push({ id: p, label: n.title, tags: n.tags.slice() });
        for (const from of this.backlinks.get(p) || []) edges.push({ source: from, target: p });
      }
      return { nodes, edges };
    }
    search(a) {
      const q = lower(trim(typeof a.query === "string" ? a.query : ""));
      const terms = q.split(/\s+/).filter(Boolean);
      const asked = a.limit == null ? 80 : Number(a.limit);
      const limit = Math.min(1000, Math.max(1, Math.trunc(Number.isFinite(asked) ? asked : 80)));
      const hits = [];
      for (const [p, n] of this.notes) {
        const title = lower(n.title), path = lower(p);
        let score = 0, at = -1, all = true;
        for (const term of terms) {
          let weight = 0;
          const filter = term.startsWith("#") || term.startsWith("tag:"), pathFilter = term.startsWith("path:");
          const tag = filter ? term.slice(term.startsWith("#") ? 1 : 4) : term;
          if (pathFilter) { if (path.includes(term.slice(5))) weight = 40; }
          else {
            if (n.tags.some((t) => lower(t) === tag)) weight += 45;
            if (!filter) {
              if (title === term) weight += 100;
              else if (title.startsWith(term)) weight += 55;
              else if (title.includes(term)) weight += 35;
              if (path.includes(term)) weight += 12;
              let match = n.folded.indexOf(term);
              if (match !== -1) {
                at = at === -1 ? match : Math.min(at, match);
                weight += 8;
                for (let i = 0; i < 5 && (match = n.folded.indexOf(term, match + term.length)) !== -1; ++i) weight += 2;
              }
            }
          }
          if (!weight) { all = false; break; }
          score += weight;
        }
        if (all) hits.push({ n, score, at });
      }
      hits.sort((x, y) => (x.score !== y.score ? y.score - x.score : byPath(x.n.path, y.n.path)));
      const results = hits.slice(0, limit).map((h) => ({ path: h.n.path, title: h.n.title, snippet: excerpt(h.n.text, h.at), score: h.score }));
      return { results, total: hits.length };
    }
    /* --------------------------- primitives -------------------------- */
    lock(fn) { return this.lockImpl(this.root, fn); }
    canonical(p) { return this.paths.get(lower(p)) || p; }
    async readRaw(p) {
      const r = await this.store.read(p, MAX_NOTE);
      return { raw: decodeText(r.bytes), bytes: r.bytes, stat: { size: r.size, mtime: r.mtime } };
    }
    historyDir(p) { return sha256(lower(p)).then((h) => ".ia-brain/history/" + h); }
    async versionIds(dir) {
      let entries;
      try { entries = await this.store.children(dir); } catch (e) { if (e.name === "NotFoundError" || e.name === "TypeMismatchError") return []; throw e; }
      return entries.filter((e) => e.kind === "file" && validVersionId(e.name)).map((e) => e.name).sort().reverse();
    }
    async saveVersion(p, bytes, timed = false) {
      // Linux autosaves keep the opening text and a checkpoint every ten
      // minutes. Manual saves and restores always protect the prior revision.
      const now = Date.now(), last = this.checkpoints.get(p);
      if (timed && last !== undefined && now >= last && now - last < 600000) return;
      const dir = await this.historyDir(p), hash = await sha256(bytes);
      let ids = await this.versionIds(dir);
      if (!ids.length || ids[0].slice(20) !== hash) {
        const dst = dir + "/" + historyStamp() + "-" + hash;
        if (!(await this.store.stat(dst))) await this.store.create(dst, bytes);
      }
      if (this.store instanceof HostStore) {
        this.checkpoints.set(p, now);
        return;
      }
      ids = await this.versionIds(dir);
      for (const id of ids.slice(HISTORY_KEEP)) await this.store.remove(dir + "/" + id).catch(() => {});
    }
    async draft(action, a) {
      if (!(this.store instanceof HostStore) || a.root !== this.root) fail("Draft vault changed.");
      const path = editable(a, "path"), file = ".ia-brain/drafts/" + await sha256(path) + ".json";
      const existing = await this.store.stat(file);
      if (action === "draft.clear") {
        if (existing) await this.store.remove(file);
        return true;
      }
      if (action === "draft.write") {
        const revision = stringField(a, "revision"), content = stringField(a, "content");
        validateText(content);
        if (!/^[a-f0-9]{64}$/.test(revision)) fail("Invalid draft revision.");
        const bytes = utf8(JSON.stringify({path, revision, content}));
        if (bytes.length > MAX_NOTE * 2 + 8192) fail("Draft too large.");
        await this.store.write(file, bytes);
        return true;
      }
      if (!existing) return null;
      const data = await this.store.read(file, MAX_NOTE * 2 + 8192);
      const draft = JSON.parse(fatalDecoder.decode(data.bytes));
      if (draft.path !== path || typeof draft.content !== "string" ||
          !/^[a-f0-9]{64}$/.test(draft.revision)) fail("Invalid recovery file.");
      validateText(draft.content);
      return draft;
    }
    async versions(p) {
      const dir = await this.historyDir(p), items = [];
      for (const id of await this.versionIds(dir)) {
        const st = await this.store.stat(dir + "/" + id).catch(() => null);
        const date = id.slice(0, 4) + "-" + id.slice(4, 6) + "-" + id.slice(6, 8) + "T" + id.slice(9, 11) + ":" + id.slice(11, 13) + ":" + id.slice(13, 15) + "." + id.slice(15, 18) + "Z";
        items.push({ id, date, revision: id.slice(20), size: st ? st.size : 0 });
      }
      return { items };
    }
    async loadVersion(p, id) {
      if (!validVersionId(id)) fail("Invalid file history ID.");
      const r = await this.store.read((await this.historyDir(p)) + "/" + id, MAX_NOTE);
      if ((await sha256(r.bytes)) !== id.slice(20)) fail("The recovery copy has changed on disk.");
      return r.bytes;
    }
    async renameHistory(from, to) {
      const old = await this.historyDir(from), next = await this.historyDir(to);
      if (old === next) return;
      for (const id of await this.versionIds(old)) {
        try {
          if (await this.store.stat(next + "/" + id)) continue;
          await moveFile(this.store, old + "/" + id, next + "/" + id);
        } catch { /* copies stay under the previous path, as in the desktop host */ }
      }
      await this.store.removeDirIfEmpty(old).catch(() => {});
    }
    async trashList() {
      const top = TRASH_PREFIX.slice(0, -1), items = [];
      const visit = async (dir) => {
        let kids;
        try { kids = await this.store.children(dir); } catch { return; }
        for (const k of kids) {
          const p = dir + "/" + k.name;
          if (k.kind === "dir") await visit(p);
          else {
            try {
              const original = restoreOriginal(p);
              if (!isEditable(original)) continue;
              if (!(this.store instanceof HostStore)) {
                items.push({ path: original, trashPath: p });
                continue;
              }
              const st = await this.store.stat(p);
              if (st?.kind === "file") items.push({ path: original, trashPath: p, size: st.size, mtime: st.mtime });
            }
            catch { /* not ours */ }
          }
        }
      };
      if (await this.store.stat(top).catch(() => null)) await visit(top);
      return { items };
    }
    /* ----------------------------- commands -------------------------- */
    async request(action, a) {
      if (this.store instanceof HostStore && ["list", "refresh", "trash.list"].includes(action)
          && (action === "trash.list" || !this.lastExpiry || Date.now() - this.lastExpiry >= 3600000)) {
        await this.lock(() => this.store.rpc("expireTrash", {}));
        this.lastExpiry = Date.now();
      }
      if (action === "list" || action === "refresh") { await this.fresh(action === "refresh"); return this.listing(); }
      if (action === "search") { await this.fresh(); return this.search(a); }
      if (action === "related") {
        await this.fresh();
        const p = this.paths.get(lower(normalizePath(stringField(a, "path"))));
        if (!p || !this.notes.has(p)) fail("Open an indexed note to find related notes.");
        const rank = this.host.BrainRelated;
        return typeof rank === "function" ? (await rank(this.notes, { ...a, path: p })) || { results: [] } : { results: [] };
      }
      if (action === "graph") { await this.fresh(); return this.graph(); }
      if (action === "trash.list") return this.trashList();
      if (["draft.read", "draft.write", "draft.clear"].includes(action))
        return this.lock(() => this.draft(action, a));
      if (action === "trash.empty") return this.lock(async () => {
        if (!(this.store instanceof HostStore) || a.root !== this.root || !Array.isArray(a.items) || !a.items.length)
          fail("Confirm the notes to remove.");
        const current = new Map((await this.trashList()).items.map(item => [item.trashPath, item]));
        if (current.size !== a.items.length) fail("The Trash changed. Reopen it and try again.");
        for (const item of a.items) {
          const st = current.get(item.trashPath);
          if (!st || st.size !== item.size || st.mtime !== item.mtime) fail("The Trash changed. Reopen it and try again.");
          this.allowPath(st.path);
          current.delete(item.trashPath);
        }
        for (const {trashPath, size, mtime} of a.items) {
          const st = await this.store.stat(trashPath);
          if (!st || st.size !== size || st.mtime !== mtime) fail("The Trash changed. Reopen it and try again.");
          await this.store.remove(trashPath, {size, mtime});
          for (let d = parentOf(trashPath); d.length > TRASH_PREFIX.length - 1; d = parentOf(d))
            await this.store.removeDirIfEmpty(d).catch(() => {});
        }
        return true;
      });
      if (action === "history.list") return this.versions(editable(a, "path"));
      if (action === "history.read") {
        const bytes = await this.loadVersion(editable(a, "path"), stringField(a, "id"));
        return { content: withoutBom(decodeText(bytes)), revision: await sha256(bytes) };
      }
      if (action === "resolve") {
        if (!this.lastScan) await this.fresh();
        const from = normalizePath(stringField(a, "path")), target = stringField(a, "target");
        const to = resolveLink(this, from, { target, markdown: a.markdown === true });
        return { path: to || null, target };
      }
      const doc = action === "document.read" || action === "document.write";
      let cmd = action;
      if (action === "history.restore") cmd = "save";
      if (action === "document.read") cmd = "read";
      if (action === "document.write") {
        if (!("revision" in a)) fail("Supply null to create or a file revision to update.");
        cmd = a.revision === null ? "create" : "save";
      }
      const mutating = ["create", "save", "trash", "rename", "mkdir", "restore"].includes(cmd);
      if (cmd !== "read" && !mutating) fail("Unknown vault command.");
      if (!this.lastScan) await this.fresh();
      if (!mutating) return this.readCommand(a, doc);
      return this.lock(() => this.mutate(cmd, action, a, doc));
    }
    async readCommand(a, doc) {
      let p = editable(a, "path");
      if (doc && isNote(p)) fail("Choose a .canvas or .base document.");
      p = this.canonical(p);
      try {
        const { raw, bytes, stat } = await this.readRaw(p);
        return await this.readResult(p, raw, bytes, stat);
      } catch (e) { throw friendly(e, "Cannot read file"); }
    }
    async mutate(cmd, action, a, doc) {
      const store = this.store;
      try {
        if (cmd === "restore") {
          const trashed = stringField(a, "trashPath"), original = restoreOriginal(trashed);
          const { raw, bytes } = await this.readRaw(trashed);
          if (await store.stat(original)) fail("Cannot restore note. Check for an existing destination.");
          await moveFile(store, trashed, original);
          for (let d = parentOf(trashed); d.length > TRASH_PREFIX.length - 1; d = parentOf(d)) await store.removeDirIfEmpty(d).catch(() => {});
          return await this.readResult(original, raw, bytes);
        }
        if (cmd === "mkdir") {
          const p = normalizePath(stringField(a, "path"));
          await store.mkdir(p);
          for (let d = p; d; d = parentOf(d)) this.folders.add(d);
          return { path: p };
        }
        let p = editable(a, "path");
        if (doc && isNote(p)) fail("Choose a .canvas or .base document.");
        if (cmd !== "create") p = this.canonical(p);
        if (cmd === "create") {
          const content = typeof a.content === "string" ? a.content : a.content === undefined ? "" : fail("Expected a text value for content.");
          validateDocument(p, content);
          const bytes = validateText(content);
          await store.create(p, bytes);
          return await this.readResult(p, content, bytes);
        }
        const { raw: original, bytes: originalBytes, stat } = await this.readRaw(p);
        if ((await sha256(originalBytes)) !== stringField(a, "revision"))
          fail("Conflict: this file changed on disk. Reopen it before saving, moving or deleting.");
        if (cmd === "save") {
          let raw, bytes;
          if (action === "history.restore") { bytes = await this.loadVersion(p, stringField(a, "id")); raw = decodeText(bytes); }
          else { raw = encodeEdit(stringField(a, "content"), original); bytes = utf8(raw); }
          validateDocument(p, withoutBom(raw));
          if (raw !== original) {
            await this.saveVersion(p, originalBytes, this.store instanceof HostStore && action === "save" && a.checkpoint === false);
            await store.replace(p, bytes, stat); // re-checks size and time right before the overwrite
          }
          return await this.readResult(p, raw, bytes);
        }
        let destination;
        if (cmd === "trash") destination = TRASH_PREFIX + randomToken() + "/" + p;
        else {
          destination = editable(a, "newPath");
          const same = isNote(p) && isNote(destination);
          if (extOf(p) !== extOf(destination) && !same) fail("Keep the document type when renaming.");
          if (destination === p) return await this.readResult(p, original, originalBytes, stat);
          if (lower(destination) !== lower(p) && (await store.stat(destination))) fail("Cannot move note. Check for an existing destination.");
        }
        // A note renamed to a new name leaves a redirect so old links keep working (vault.cpp "preserve").
        const preserve = cmd === "rename" && isNote(p) && lower(p) !== lower(destination);
        let previous = null;
        if (preserve) {
          if (await store.stat(destination)) fail("A file with that name already exists.");
          await this.loadRedirects();
          if (this.redirectError) fail(this.redirectError);
          previous = new Map(this.redirects);
          const updated = new Map(previous), note = parseNote(p, original, "");
          updated.set(p, { to: destination, aliases: [...note.aliases, note.title] });
          // Publish the navigation record first; a still-present file always wins over a redirect.
          await this.writeRedirects(updated);
          this.redirects = updated;
        }
        try { await moveFile(store, p, destination, stat); }
        catch (e) {
          if (preserve) { try { await this.writeRedirects(previous); } catch { /* the live file still wins */ } this.redirects = previous; }
          throw e;
        }
        this.forget(p);
        if (cmd === "trash") return { trashed: p, trashPath: destination };
        await this.renameHistory(p, destination);
        return await this.readResult(destination, original, originalBytes);
      } catch (e) { throw friendly(e); }
    }
    /* --------------------------- attachments ------------------------- */
    async attach(file) {
      const limit = this.kind === "folder" ? MAX_ATTACH_FOLDER : MAX_ATTACH_DEMO;
      if (!file || typeof file.size !== "number") fail("Select a regular file.");
      if (file.size > limit) fail(this.kind === "folder" ? "Attachments must be under 256 MiB." : "Sample vault attachments must be under 20 MiB. Open a folder vault for larger files.");
      const name = String(file.name || "attachment").replace(/[<>:"|?*\\/\u0000-\u001f]/g, "_").replace(/[ .]+$/, "") || "attachment";
      const dot = name.lastIndexOf("."), stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
      return this.lock(async () => {
        for (let n = 0; n < 10000; n++) {
          const rel = "Attachments/" + (n ? stem + " (" + n + ")" + ext : name);
          let p;
          try { p = normalizePath(rel); } catch { fail("This file name cannot be stored in the vault."); }
          if (await this.store.stat(p)) continue;
          try { await this.store.create(p, this.kind === "folder" ? file : new Uint8Array(await file.arrayBuffer())); }
          catch (e) { throw friendly(e, "Cannot copy this attachment into the vault"); }
          this.files.set(p, file.size);
          this.folders.add("Attachments");
          return { path: p };
        }
        fail("Too many attachments share this name.");
      });
    }
    async imageData(a) {
      const p = normalizePath(stringField(a, "path")), type = IMAGE_TYPES[extOf(p)];
      if (!type) fail("This picture type cannot be displayed inline.");
      const r = await this.store.read(p, MAX_IMAGE).catch((e) => { throw friendly(e, "Cannot read image"); });
      if (!r.size) fail("Invalid image.");
      return { dataUrl: "data:image/" + type + ";base64," + base64(r.bytes) };
    }
    /* ----------------------------- graph IO -------------------------- */
    graphIO() {
      const self = this, store = this.store;
      return Object.freeze({
        async notesGraph() { await self.fresh(); return self.graph(); },
        async exists(p) { const s = await store.stat(internalPath(p)).catch(() => null); return !!s && s.kind === "file"; },
        async readText(p) {
          self.allowPath(p);
          const r = await store.read(internalPath(p), MAX_GRAPH_TEXT).catch((e) => { throw friendly(e, "Cannot read " + p); });
          if (r.bytes.indexOf(0) !== -1) fail("This file contains binary data.");
          try { return withoutBom(fatalDecoder.decode(r.bytes)); } catch { fail("This file needs UTF-8 encoding."); }
        },
        writeExport(name, content) { return self.writeExport(name, content); },
        identity() { return self.root; },
        async listFiles() { await self.fresh(); return [...self.notes.keys(), ...self.files.keys()].sort(byPath); },
        async stamp(p) {
          const s = await store.stat(internalPath(p)).catch(() => null);
          return s && s.kind === "file" ? s.size + ":" + s.mtime : null;
        },
        writeCodeGraph(content) { return self.writeCodeGraph(content); },
        writeConceptGraph(content) { return self.writeCodeGraph(content, ".ia-brain/concepts/graphify-out/graph.json"); },
      });
    }
    async writeExport(name, content) {
      const text = typeof content === "string" ? content : JSON.stringify(content);
      const bytes = validateGraphText(text);
      let clean = baseName(String(name || "graph.json").replace(/\\/g, "/")).replace(/[<>:"|?*\u0000-\u001f]/g, "_").replace(/^[. ]+|[ .]+$/g, "");
      if (!clean || reservedName(clean)) clean = "graph.json";
      const dot = clean.lastIndexOf("."), stem = dot > 0 ? clean.slice(0, dot) : clean, ext = dot > 0 ? clean.slice(dot) : ".json";
      return this.lock(async () => {
        for (let n = 0; n < 10000; n++) {
          const p = internalPath(".ia-brain/exports/" + (n ? stem + " (" + n + ")" : stem) + ext);
          if (await this.store.stat(p)) continue;
          try { await this.store.create(p, bytes); } catch (e) { throw friendly(e, "Could not write the graph export"); }
          return p;
        }
        fail("Could not create a new graph export.");
      });
    }
    async writeCodeGraph(content, destination = ".ia-brain/code-index/graphify-out/graph.json") {
      const text = typeof content === "string" ? content : JSON.stringify(content);
      let parsed;
      try { parsed = JSON.parse(text); } catch { parsed = null; }
      if (!parsed || typeof parsed !== "object") fail("The code graph must be a JSON object.");
      const bytes = validateGraphText(text), p = destination;
      return this.lock(async () => {
        const st = await this.store.stat(p);
        if (st && st.kind !== "file") fail("The code index output is not a regular file.");
        try { await this.store.write(p, bytes); } catch (e) { throw friendly(e, "Cannot write the code graph"); }
        return p;
      });
    }
  }
  function validateGraphText(text) {
    if (LONE_SURROGATE.test(text) || text.includes("\u0000")) fail("The graph text is not valid UTF-8.");
    const bytes = utf8(text);
    if (bytes.length > MAX_GRAPH_TEXT) fail("The graph is too large to store.");
    return bytes;
  }
  function stringField(a, name) {
    if (typeof a[name] !== "string") fail("Expected a text value for " + name + ".");
    return a[name];
  }
  function editable(a, field) {
    const p = normalizePath(stringField(a, field));
    if (!isEditable(p)) fail("Choose a Markdown note, canvas or base.");
    return p;
  }
  function validVersionId(id) { return /^[0-9]{8}T[0-9]{9}Z-[0-9a-f]{64}$/.test(id); }
  function historyStamp() {
    const t = new Date(), z = (n, w = 2) => String(n).padStart(w, "0");
    return t.getUTCFullYear() + z(t.getUTCMonth() + 1) + z(t.getUTCDate()) + "T" + z(t.getUTCHours()) + z(t.getUTCMinutes()) + z(t.getUTCSeconds()) + z(t.getUTCMilliseconds(), 3) + "Z";
  }
  function restoreOriginal(trashPath) {
    if (typeof trashPath !== "string" || !trashPath.startsWith(TRASH_PREFIX)) fail("Choose an AI Brain trash entry.");
    const start = TRASH_PREFIX.length, slash = trashPath.indexOf("/", start);
    if (slash === -1 || slash - start !== 24 || !/^[0-9a-f]{24}$/.test(trashPath.slice(start, slash))) fail("Invalid trash entry.");
    return normalizePath(trashPath.slice(slash + 1));
  }

  /* ------------------------------------------------------------------ *
   * Graph fallback (used only when browser-graph.js is not loaded)
   * ------------------------------------------------------------------ */
  async function fallbackGraph(cmd, p, io) {
    if (cmd === "graph.sources")
      return { sources: [{ id: "notes", label: "Note links", available: true }, { id: "graphify", label: "Graphify", available: false },
        { id: "atlas", label: "Knowledge Atlas", available: false }, { id: "code", label: "Code graph", available: false }] };
    if (cmd === "graph.buildCode") fail("Building a code graph needs the browser graph module (browser-graph.js) or the desktop app.");
    if ((p.source || "notes") !== "notes") fail("Only the note graph is available in this browser without browser-graph.js.");
    const g = await io.notesGraph(), adj = new Map(g.nodes.map((n) => [n.id, new Set()]));
    for (const e of g.edges) { adj.get(e.source)?.add(e.target); adj.get(e.target)?.add(e.source); }
    const node = (n) => ({ id: n.id, label: n.label, path: n.id, tags: n.tags, degree: adj.get(n.id).size, community: "", kind: "note" });
    const byId = new Map(g.nodes.map((n) => [n.id, n]));
    const limit = Math.min(2000, Math.max(1, Number(p.limit) || 200));
    const view = (ids) => {
      const keep = new Set([...ids].slice(0, limit));
      return { source: "notes", nodes: [...keep].map((id) => node(byId.get(id))), edges: g.edges.filter((e) => keep.has(e.source) && keep.has(e.target)).map((e) => ({ ...e, relation: "wikilink" })),
        communities: [], totalNodes: g.nodes.length, totalEdges: g.edges.length, shown: keep.size };
    };
    const need = (id) => { if (!byId.has(id)) fail("That node is not in this graph."); return id; };
    if (cmd === "graph.view") {
      const q = lower(String(p.query || ""));
      return view(g.nodes.filter((n) => !q || lower(n.label).includes(q) || lower(n.id).includes(q)).sort((a, b) => adj.get(b.id).size - adj.get(a.id).size).map((n) => n.id));
    }
    if (cmd === "graph.neighbors") {
      const start = need(p.id), depth = Math.min(8, Math.max(0, Number(p.depth ?? 1))), seen = new Set([start]);
      let frontier = [start];
      for (let d = 0; d < depth; d++) frontier = frontier.flatMap((id) => [...adj.get(id)].filter((x) => !seen.has(x) && seen.add(x)));
      return view(seen);
    }
    if (cmd === "graph.detail") { const id = need(p.id); return { node: node(byId.get(id)), neighbors: [...adj.get(id)].map((x) => node(byId.get(x))) }; }
    if (cmd === "graph.path") {
      const from = need(p.from), to = need(p.to);
      const parent = new Map([[from, null]]), q2 = [from];
      while (q2.length) { const c = q2.shift(); if (c === to) break; for (const x of adj.get(c)) if (!parent.has(x)) { parent.set(x, c); q2.push(x); } }
      if (!parent.has(to)) return { found: false, path: [], edges: [] };
      const ids = [];
      for (let c = to; c !== null; c = parent.get(c)) ids.unshift(c);
      const edges = ids.slice(1).map((id, i) => ({ source: ids[i], target: id, relation: "wikilink" }));
      return { found: true, path: ids.map((id) => node(byId.get(id))), edges };
    }
    if (cmd === "graph.export") {
      const body = JSON.stringify({ directed: true, multigraph: false, graph: { producer: "IA Brain V1", source: "notes" },
        nodes: g.nodes.map((n) => ({ id: n.id, label: n.label, node_kind: "note", source_file: n.id })), links: g.edges }, null, 1);
      return { path: await io.writeExport("notes-graph.json", body), nodes: g.nodes.length, edges: g.edges.length };
    }
    fail("Unknown graph command.");
  }

  /* ------------------------------------------------------------------ *
   * Adapter: vault selection, persistence of folder access, command bus
   * ------------------------------------------------------------------ */
  function makeLock(locks) {
    const local = new Map();
    return function lock(root, fn) {
      if (locks && typeof locks.request === "function") {
        const ctl = typeof AbortController === "function" ? new AbortController() : null;
        const timer = ctl && setTimeout(() => ctl.abort(), 10000);
        return locks.request("ia-brain-vault:" + root, ctl ? { signal: ctl.signal } : {}, async () => {
          clearTimeout(timer);
          return fn();
        }).catch((e) => {
          if (e && e.name === "AbortError") throw new BrainError("Another AI Brain window is busy editing this vault.");
          throw e;
        });
      }
      const prev = local.get(root) || Promise.resolve();
      const job = prev.then(fn, fn);
      local.set(root, job.catch(() => {}));
      return job;
    };
  }

  function createAdapter(env = {}) {
    const g = env.global || global;
    const caps = {
      folderAccess: typeof g.showDirectoryPicker === "function" || !!g.BrainLinuxHost,
      filePicker: typeof g.showOpenFilePicker === "function",
      fileInput: !!(g.document && g.document.createElement),
      indexedDB: !!g.indexedDB,
      webLocks: !!(g.navigator && g.navigator.locks),
      secureContext: g.isSecureContext !== false,
      persistentStorage: !!(g.navigator && g.navigator.storage && g.navigator.storage.persist),
    };
    const lock = env.lock || makeLock(g.navigator && g.navigator.locks);
    let kvPromise = null, vault = null, pendingReconnect = null, busy = 0, queue = Promise.resolve();
    const notices = [];
    const notify = env.notify || ((text) => {
      notices.push(text);
      try { g.console && g.console.info("[AI Brain browser] " + text); } catch { /* ignore */ }
      try { g.dispatchEvent && g.dispatchEvent(new CustomEvent("brain-browser-notice", { detail: text })); } catch { /* ignore */ }
      if (!g.document) return;
      setTimeout(() => {
        const box = g.document.getElementById("toast");
        if (!box) return;
        box.textContent = text;
        box.hidden = false;
        setTimeout(() => { if (box.textContent === text) box.hidden = true; }, 9000);
      }, 600);
    });

    function storage() {
      if (!kvPromise) kvPromise = (async () => {
        if (env.kv) return env.kv;
        if (g.indexedDB) {
          try { return await IdbKV.open(g.indexedDB); } catch { /* fall through */ }
        }
        try {
          const ls = g.localStorage;
          ls.setItem("ia-brain-store-v1/probe", "1");
          ls.removeItem("ia-brain-store-v1/probe");
          notify("IndexedDB is unavailable, so the sample vault is kept in this browser's small localStorage area.");
          return new LocalKV(ls);
        } catch {
          notify("Browser storage is unavailable here. Sample vault edits last only until this tab is closed.");
          return new MemoryKV();
        }
      })();
      return kvPromise;
    }
    async function meta(key, value) {
      const kv = await storage();
      if (arguments.length === 1) return kv.metaGet(key).catch(() => undefined);
      try { await kv.metaSet(key, value); } catch { /* remembering is best effort */ }
    }

    async function openDemo() {
      const kv = await storage(), name = "demo";
      const store = new KVStore(kv, name);
      if (!(await kv.keys(store.prefix)).length && !(await kv.metaGet("demo-seeded").catch(() => false))) {
        const source = g.BrainDemoFiles && typeof g.BrainDemoFiles === "object" && Object.keys(g.BrainDemoFiles).length ? g.BrainDemoFiles : BUILTIN_SAMPLE;
        const ops = [], dirs = new Set();
        for (const [path, text] of Object.entries(source)) {
          let p;
          try { p = internalPath(path); } catch { continue; }
          if (typeof text !== "string" || LONE_SURROGATE.test(text)) continue;
          const bytes = utf8(text);
          for (let d = parentOf(p); d; d = parentOf(d)) dirs.add(d);
          ops.push({ put: store.fileRec(p, bytes) });
        }
        for (const d of dirs) ops.push({ put: { k: store.key(d), p: d, kind: "dir", data: null, size: 0, mtime: store.now() } });
        try { await kv.tx(ops, { "demo-seeded": true }); }
        catch (e) {
          if (kv.kind === "memory") throw friendly(e);
          notify("Browser storage refused the sample vault (" + ((e && e.name) || "error") + "). It will last only until this tab is closed.");
          kvPromise = Promise.resolve(new MemoryKV());
          return openDemo();
        }
        try { g.navigator?.storage?.persist?.().catch(() => {}); } catch { /* optional */ }
      }
      await meta("active", { kind: "demo" });
      return new Vault({ store, root: DEMO_ROOT, name: DEMO_NAME, kind: "demo", lock, host: g });
    }

    async function rememberFolder(handle) {
      const list = (await meta("folders")) || [];
      let entry = null;
      for (const f of list) {
        try { if (f.handle && (await f.handle.isSameEntry(handle))) { entry = f; break; } } catch { /* stale */ }
      }
      if (!entry) { entry = { id: randomToken().slice(0, 12), name: handle.name }; list.unshift(entry); }
      entry.handle = handle; entry.name = handle.name; entry.last = Date.now();
      list.sort((a, b) => (b.last || 0) - (a.last || 0));
      await meta("folders", list.slice(0, 12));
      await meta("active", { kind: "folder", id: entry.id });
      return entry;
    }
    function folderVault(entry) {
      return new Vault({ store: new FolderStore(entry.handle), root: "browser-folder:" + entry.id + "/" + entry.name, name: entry.name, kind: "folder", lock, host: g });
    }
    async function permission(handle, ask) {
      const opts = { mode: "readwrite" };
      try {
        if ((await handle.queryPermission(opts)) === "granted") return true;
        return ask ? (await handle.requestPermission(opts)) === "granted" : false;
      } catch { return false; }
    }

    const linuxHost = g.BrainLinuxHost || null;
    function hostVault(info) {
      return new Vault({ store: new HostStore(linuxHost, info.root), root: info.root, name: info.name, kind: "folder", lock, host: g });
    }
    async function current() {
      if (vault) return vault.info();
      if (linuxHost) {
        const info = await linuxHost.rpc("current");
        if (info && info.root) { setVault(hostVault(info)); return vault.info(); }
      }
      const active = await meta("active");
      if (active && active.kind === "folder") {
        const entry = ((await meta("folders")) || []).find((f) => f.id === active.id);
        if (entry && entry.handle && caps.folderAccess) {
          if (await permission(entry.handle, false)) {
            try { await entry.handle.values().next(); setVault(folderVault(entry)); return vault.info(); }
            catch { notify("The folder “" + entry.name + "” is no longer available. Showing the sample vault."); }
          } else {
            pendingReconnect = entry;
            notify("The browser needs your permission again to edit “" + entry.name + "”. Choose Open vault to reconnect it.");
            return { root: "", name: entry.name };
          }
        }
      }
      if (!caps.folderAccess)
        notify("This browser cannot open local folders (File System Access API missing" + (caps.secureContext ? "" : "; page is not a secure context") +
          "). Using the sample vault stored in this browser. Use current Edge or Chrome on desktop to edit a folder.");
      setVault(await openDemo());
      return vault.info();
    }

    function missingFolderAccess() {
      return new BrainError("Opening a local folder needs the File System Access API, available in current Microsoft Edge and Google Chrome on desktop" +
        (caps.secureContext ? "." : " from a secure page (file:// or http://localhost).") + " The sample vault still works and is stored in this browser.");
    }
    async function openVault() {
      if (linuxHost) {
        const info = await linuxHost.rpc("chooseFolder");
        if (!info || info.cancelled) return { cancelled: true };
        setVault(hostVault(info));
        await vault.fresh(true);
        return vault.info();
      }
      if (!caps.folderAccess) throw missingFolderAccess();
      // Reconnect a remembered folder first: one click, no picker, while the click still counts as a user gesture.
      if (pendingReconnect) {
        const entry = pendingReconnect;
        pendingReconnect = null;
        if (await permission(entry.handle, true)) {
          await rememberFolder(entry.handle);
          setVault(folderVault(entry));
          return vault.info();
        }
      }
      let handle;
      try {
        const opts = { id: "ia-brain-vault", mode: "readwrite" };
        const last = ((await meta("folders")) || [])[0];
        if (last && last.handle) opts.startIn = last.handle;
        try { handle = await g.showDirectoryPicker(opts); }
        catch (e) { if (e && e.name === "TypeError" && opts.startIn) { delete opts.startIn; handle = await g.showDirectoryPicker(opts); } else throw e; }
      } catch (e) {
        if (e && e.name === "AbortError") return { cancelled: true };
        if (e && e.name === "SecurityError") throw new BrainError("The browser blocked the folder picker. Click Open vault again.");
        throw friendly(e, "The folder picker failed");
      }
      if (!(await permission(handle, true))) throw new BrainError("AI Brain needs permission to edit files in this folder.");
      const entry = await rememberFolder(handle);
      setVault(folderVault(entry));
      await vault.fresh(true);
      return vault.info();
    }

    function pickFile() {
      if (caps.filePicker) {
        return g.showOpenFilePicker({ id: "ia-brain-attach", multiple: false }).then(async ([h]) => h.getFile(), (e) => {
          if (e && e.name === "AbortError") return null;
          throw friendly(e, "The file picker failed");
        });
      }
      if (!caps.fileInput) return Promise.reject(new BrainError("This browser cannot pick files."));
      return new Promise((resolve) => {
        const input = g.document.createElement("input");
        input.type = "file";
        input.addEventListener("change", () => resolve(input.files && input.files[0] ? input.files[0] : null), { once: true });
        input.addEventListener("cancel", () => resolve(null), { once: true });
        input.click();
      });
    }
    function openBlob(blob) {
      const url = URL.createObjectURL(blob), a = g.document.createElement("a");
      a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    function openExternal(p) {
      const url = stringField(p, "url");
      if (!(url.startsWith("https://") || url.startsWith("http://")) || url.length > 4096 || /[\r\n\t "\\\u0000]/.test(url))
        fail("Choose an HTTP or HTTPS link.");
      if (!g.document) fail("Cannot open links here.");
      const a = g.document.createElement("a");
      a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer";
      a.click();
      return { opened: true };
    }
    async function openAttachment(v, p) {
      const path = normalizePath(stringField(p, "path")), type = OPEN_TYPES[extOf(path)];
      const st = await v.store.stat(path).catch(() => null);
      if (!st || st.kind !== "file" || !type) fail("Open this file from File Explorer.");
      openBlob(await v.store.blob(path, type));
      return { opened: true };
    }

    async function graphCommand(v, cmd, p) {
      const io = v.graphIO();
      if (typeof g.BrainWebGraph === "function") {
        try { return await g.BrainWebGraph(cmd, p, io); } catch (e) { throw friendly(e); }
      }
      return fallbackGraph(cmd, p, io);
    }

    function setVault(v) {
      vault = v;
      try { env.onVault && env.onVault(v); } catch { /* observer only */ }
    }
    function needVault() { if (!vault) fail("Choose a vault folder first."); return vault; }
    async function dispatch(command, p) {
      if(vault && command!=="openVault" && command!=="openDemo"){
        if(vault.curated===undefined)await vault.detectCurated();
        for(const key of ["path","newPath","trashPath"])vault.allowPath(p[key]);
        if(vault.curated && ["graph.buildCode","graph.buildConcepts"].includes(command))fail("This curated Atlas uses its existing graph and hierarchy.");
      }
      if (linuxHost && (command === "revealVault" || command === "closeReady" || command === "closeCancelled" || command === "openExternal" || command === "openAttachment" || command === "saveHtml" ||
          command.startsWith("atlas.") || command.startsWith("fenix.") || command.startsWith("retrieval.")))
        return linuxHost.rpc(command, { ...p, root: vault ? vault.root : "" });
      switch (command) {
        case "current": return current();
        case "openDemo": setVault(await openDemo()); pendingReconnect = null; await vault.fresh(true); return vault.info();
        case "closeReady": case "closeCancelled": return { ok: true };
        case "revealVault":
          fail("Browsers cannot show folders in File Explorer." + (vault && vault.kind === "folder" ? " This vault is the folder “" + vault.name + "”." : " The sample vault is stored inside this browser."));
          break;
        case "openExternal": return openExternal(p);
        case "openAttachment": return openAttachment(needVault(), p);
        case "readImage": return needVault().imageData(p);
        case "readSource": return readSource(needVault(), p);
        case "saveHtml": return saveHtml(p);
        default: {
          const v = needVault();
          if (command.startsWith("graph.")) return graphCommand(v, command, p);
          return v.request(command, p);
        }
      }
    }
    async function readSource(v, p) {
      const path = normalizePath(stringField(p, "path"));
      if (!SOURCE_TYPES.has(extOf(path))) fail("Unsupported source file type.");
      const r = await v.store.read(path, MAX_SOURCE).catch((e) => {
        throw e instanceof BrainError ? new BrainError("Choose an existing text file smaller than 1 MiB.") : friendly(e, "Cannot read source");
      });
      if (r.bytes.indexOf(0) !== -1) fail("This is a binary file.");
      try { return { content: withoutBom(fatalDecoder.decode(r.bytes)) }; } catch { fail("Source preview requires a UTF-8 text file."); }
    }
    async function saveHtml(p) {
      const html = stringField(p, "html"), bytes = utf8(html);
      if (bytes.length > MAX_HTML) fail("Export a smaller folder. The HTML limit is 48 MiB.");
      const name = (typeof p.name === "string" && p.name.replace(/[\/:*?"<>| -]/g, "-").slice(0, 120)) || "Notebook";
      const fileName = /.html?$/i.test(name) ? name : name + ".html";
      if (typeof g.showSaveFilePicker === "function") {
        try {
          const h = await g.showSaveFilePicker({ id: "ia-brain-html", suggestedName: fileName, types: [{ description: "HTML notebook", accept: { "text/html": [".html"] } }] });
          const w = await h.createWritable();
          try { await w.write(bytes); await w.close(); } catch (e) { try { await w.abort(); } catch { /* closed */ } throw e; }
          return { path: h.name };
        } catch (e) {
          if (e && e.name === "AbortError") return { cancelled: true };
          if (!(e && e.name === "SecurityError")) throw friendly(e, "Cannot save the HTML file");
          // The click is too old for a picker: fall back to a download.
        }
      }
      if (!g.document) fail("This browser cannot save files.");
      const url = URL.createObjectURL(new Blob([bytes], { type: "text/html;charset=utf-8" })), a = g.document.createElement("a");
      a.href = url; a.download = fileName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 15000);
      return { path: fileName + " (Downloads)" };
    }
    const WRITES = new Set(["save", "create", "rename", "trash", "trash.empty", "draft.write", "draft.clear", "restore", "mkdir", "history.restore", "document.write", "chooseAttachment",
      "graph.buildCode", "graph.buildConcepts", "graph.export", "saveHtml"]);
    function call(command, payload = {}) {
      if (typeof command !== "string") return Promise.reject(new BrainError("Invalid request."));
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return Promise.reject(new BrainError("Invalid request."));
      const p = { ...payload }, counted = WRITES.has(command);
      if (counted) busy++;
      const done = (x) => { if (counted) busy--; return x; };
      const fault = (e) => { if (counted) busy--; throw e instanceof BrainError ? e : friendly(e); };
      // Pickers start at once, ahead of the queue, so the click still counts as a user gesture.
      if (command === "openVault") {
        if (!pickerRun) pickerRun = openVault().finally(() => { pickerRun = null; });
        return pickerRun.then(done, fault);
      }
      if (command === "chooseAttachment") {
        const job = Promise.resolve().then(() => {
          const v = needVault();
          return pickFile().then((file) => (file ? v.attach(file) : { cancelled: true }));
        });
        return job.then(done, fault);
      }
      const job = queue.then(() => dispatch(command, p));
      queue = job.catch(() => {});
      return job.then(done, fault);
    }
    let pickerRun = null;

    return {
      call,
      capabilities: () => ({ ...caps }),
      notices,
      busy: () => busy, // vault writes in flight
      graphIO() {
        // Bound to whichever vault is open when each method runs (source.js keeps the object).
        const live = () => needVault().graphIO();
        const io = {};
        for (const k of ["notesGraph", "exists", "readText", "writeExport", "listFiles", "stamp", "writeCodeGraph", "writeConceptGraph"])
          io[k] = (...args) => { try { return live()[k](...args); } catch (e) { return Promise.reject(e); } };
        io.identity = () => (vault ? vault.root : "");
        return Object.freeze(io);
      },
      root: () => (vault ? vault.root : ""),
      vault: () => vault,
      async resetDemo() {
        const kv = await storage(), store = new KVStore(kv, "demo");
        await kv.tx((await kv.keys(store.prefix)).map((k) => ({ del: k })), { "demo-seeded": false });
        if (vault && vault.kind === "demo") setVault(null);
      },
      async forgetFolders() { await meta("folders", undefined); await meta("active", { kind: "demo" }); },
    };
  }

  /* ------------------------------------------------------------------ *
   * Exports and registration
   * ------------------------------------------------------------------ */
  const api = {
    createAdapter, Vault, KVStore, FolderStore, HostStore, MemoryKV, LocalKV, IdbKV, moveFile, normalizePath, internalPath,
    parseNote, resolveLink, encodeEdit, sha256, sha256Fallback, restoreOriginal, validVersionId, fallbackGraph, TRASH_PREFIX,
  };
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (typeof window === "undefined" || global !== window) return;
  const nativeBridge = Object.prototype.hasOwnProperty.call(window, "brain") || (window.chrome && window.chrome.webview);
  if (nativeBridge) return;

  const adapter = createAdapter();
  const nativeAtlas = !!(window.BrainLinuxHost && window.BrainLinuxHost.info && window.BrainLinuxHost.info.nativeAtlas);
  Object.defineProperty(window, "brain", { value: Object.freeze(nativeAtlas ? { call: adapter.call, nativeAtlas: true } : { call: adapter.call }), configurable: false, writable: false });
  window.BrainBrowserVault = Object.freeze({
    version: 1,
    capabilities: adapter.capabilities,
    notices: () => adapter.notices.slice(),
    resetDemo: adapter.resetDemo,
    forgetFolders: adapter.forgetFolders,
    graphIO: adapter.graphIO,
  });
  /* Unload guard. app.js guards its own dirty draft (and the canvas) in its
   * beforeunload handler and keeps a recoverable copy in localStorage; this one
   * only covers a vault write that is still in progress when the tab closes. */
  window.addEventListener("beforeunload", (ev) => {
    if (!adapter.busy()) return undefined;
    ev.preventDefault();
    ev.returnValue = "";
    return "";
  });
})(typeof globalThis !== "undefined" ? globalThis : this);
