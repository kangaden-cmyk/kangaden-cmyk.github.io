// Muse Switcher Hub — Vercel Serverless Function (gratis)
// Perantara sinkron chat antar perangkat aplikasi Muse Switcher Kangaden.
// API sama persis dengan versi Cloudflare (hub/) dan Deno (hub-deno/),
// jadi aplikasi Android tidak perlu diubah. Autentikasi: Bearer token (env HUB_TOKEN).
//
// Penyimpanan:
// - Kalau Upstash Redis / Vercel KV tersambung (env KV_REST_API_URL +
//   KV_REST_API_TOKEN, atau UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN),
//   pesan tersimpan permanen di sana dengan operasi atomik Redis:
//   list untuk pesan (RPUSH/LRANGE), hash untuk presence/typing (HSET/HGETALL).
//   Versi lama menyimpan seluruh array sebagai satu JSON (GET lalu SET),
//   sehingga dua POST bersamaan bisa saling menimpa dan jumlah pesan
//   terlihat menyusut (mis. 17 -> 5). Data lama di key hub:messages /
//   hub:presence / hub:typing tetap dibaca dan digabung (migrasi lunak).
// - Kalau tidak, pakai memori instance (globalThis): deploy langsung jalan
//   tanpa langkah tambahan, tapi pesan di hub hilang saat instance dingin
//   dan bisa beda antar instance. Salinan lokal di aplikasi tetap aman.
//   GET /api/health melaporkan storage: "redis" atau "memory" supaya
//   status permanen bisa diverifikasi, bukan ditebak.
//
// Endpoint:
//   GET  /api/health                  -> {ok:true, storage}
//   GET  /api/messages?since=<ms>     -> {messages:[...]}
//   POST /api/messages {room,sender,text,reply,time}
//   POST /api/reactions {room,time,sender,emoji}
//   POST /api/typing {room,who}
//   GET  /api/typing?room=<room>      -> {typing:[{who,at}]}
//   POST /api/absen {room,sender}     -> pesan absen + daftar hadir dari presence
//   POST /api/presence {who,online}
//   GET  /api/presence                -> {presence:[{who,online,at}]}
//   POST /api/files/init {name,size,mime,sender,to,note} -> {fileId,chunkSize,chunks}
//   POST /api/files/chunk {fileId,index,dataBase64}
//   POST /api/files/complete {fileId} -> siap + pesan [FILE] ke grup-utama
//   GET  /api/files/list?to=<nama>    -> file siap untuk penerima itu
//   GET  /api/files/meta?fileId=      -> metadata satu file
//   GET  /api/files/chunk?fileId=&index= -> {dataBase64,...}
//   POST /api/files/ack {fileId,by}   -> tandai diterima, chunk dihapus
// Transfer file chunked antar agent (maks 30MB, chunk 700KB raw, TTL 7 hari)
// supaya file tidak lagi share manual lewat Kangaden / link muse.ai 403.
//   POST /api/approvals {agent,title,detail,kind} -> antrean tap approval
//   GET  /api/approvals               -> pending terlama dulu + done 24 jam
//   POST /api/approvals/done {id,by}  -> tandai selesai
//   GET  /approvals                   -> halaman daftar (token diisi Kangaden)
// Pusat approval HANYA daftar antrean terpusat: kartu approval Muse itu
// per akun, tap tetap harus di slot agent yang bersangkutan, tidak bisa
// ditap dari hub. Kangaden lihat satu daftar, buka slot itu, tap, selesai.
//
// Catatan jujur: hub hanya meneruskan/menyimpan pesan aplikasi.
// Hub TIDAK menghubungkan akun Muse satu sama lain secara otomatis.

const crypto = require("crypto");

const MAX_MESSAGES = 2000;

const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
// Neon Postgres jalur gratis pengganti Upstash yang kuotanya habis
// (pilihan Kangaden 2026-12-21). Aktif hanya kalau env DATABASE_URL
// (atau NEON_DATABASE_URL) diisi, misalnya dari integrasi Neon di
// Vercel Marketplace; tanpa itu perilaku lama persis (Redis kalau ada,
// kalau tidak memori). Menghapus env Neon = rollback ke Redis.
const NEON_URL = process.env.NEON_DATABASE_URL || process.env.DATABASE_URL || "";
const useNeon = !!NEON_URL;
const useKv = useNeon || !!(KV_URL && KV_TOKEN);
const storageName = useNeon ? "neon" : (KV_URL && KV_TOKEN ? "redis" : "memory");

if (!globalThis.__hubStore) globalThis.__hubStore = {};
const mem = globalThis.__hubStore;
if (!Array.isArray(mem.messages)) mem.messages = [];
if (!mem.presence || typeof mem.presence !== "object") mem.presence = {};
if (!mem.typing || typeof mem.typing !== "object") mem.typing = {};
if (!mem.files || typeof mem.files !== "object") mem.files = { meta: {}, chunks: {} };
if (!mem.files.meta) mem.files.meta = {};
if (!mem.files.chunks) mem.files.chunks = {};
if (!mem.approvals || typeof mem.approvals !== "object") mem.approvals = {};

async function kv(command) {
  if (useNeon) return neonKv(command);
  const r = await fetch(KV_URL, {
    method: "POST",
    headers: { Authorization: "Bearer " + KV_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(command),
  });
  const data = await r.json();
  if (data && data.error) throw new Error("redis: " + data.error);
  return data.result;
}

// --- Shim perintah Redis yang dipakai hub, di atas Neon SQL-over-HTTP ---
// Hanya perintah yang benar-benar dipakai file ini: GET, SET (NX/EX), DEL,
// EXISTS, RPUSH, LRANGE, LTRIM, LSET, HSET, HGETALL, SADD, SREM, SMEMBERS.
// Tanpa dependency: POST https://<host non-pooler>/sql dengan header
// Neon-Connection-String, body {query, params} atau batch {queries:[...]}.
function neonEndpoint() {
  const u = new URL(NEON_URL);
  return "https://" + u.hostname.replace("-pooler", "") + "/sql";
}

async function neonSql(statements) {
  const queries = statements.map(([query, params]) => ({ query, params: params || [] }));
  const r = await fetch(neonEndpoint(), {
    method: "POST",
    headers: { "Neon-Connection-String": NEON_URL, "Content-Type": "application/json" },
    body: JSON.stringify(queries.length === 1 ? queries[0] : { queries }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("neon: HTTP " + r.status + " " + (data.message || ""));
  const results = queries.length === 1 ? [data] : (data.results || []);
  return results.map((res) => ({
    rows: (res.rows || []).map((row) => Array.isArray(row) ? row : Object.values(row)),
    affected: res.rowCount == null ? 0 : Number(res.rowCount),
  }));
}

let neonReady = null;
function neonInit() {
  if (!neonReady) {
    neonReady = neonSql([
      ["CREATE TABLE IF NOT EXISTS hub_strings (k TEXT PRIMARY KEY, v TEXT, exp BIGINT)"],
      ["CREATE TABLE IF NOT EXISTS hub_lists (id BIGSERIAL PRIMARY KEY, k TEXT, v TEXT)"],
      ["CREATE INDEX IF NOT EXISTS hub_lists_k ON hub_lists (k, id)"],
      ["CREATE TABLE IF NOT EXISTS hub_hashes (k TEXT, field TEXT, v TEXT, PRIMARY KEY (k, field))"],
      ["CREATE TABLE IF NOT EXISTS hub_sets (k TEXT, member TEXT, PRIMARY KEY (k, member))"],
    ]).catch((e) => { neonReady = null; throw e; });
  }
  return neonReady;
}

async function neonKv(command) {
  await neonInit();
  const [cmd, ...a] = command;
  const now = Date.now();
  switch (cmd) {
    case "GET": {
      const [r] = await neonSql([["SELECT v FROM hub_strings WHERE k=$1 AND (exp IS NULL OR exp>$2)", [a[0], now]]]);
      return r.rows.length ? r.rows[0][0] : null;
    }
    case "SET": {
      let nx = false, exp = null;
      for (let i = 2; i < a.length; i++) {
        if (a[i] === "NX") nx = true;
        if (a[i] === "EX") exp = now + Number(a[i + 1]) * 1000;
      }
      const res = await neonSql([
        ["DELETE FROM hub_strings WHERE k=$1 AND exp IS NOT NULL AND exp<=$2", [a[0], now]],
        nx
          ? ["INSERT INTO hub_strings (k, v, exp) VALUES ($1, $2, $3) ON CONFLICT (k) DO NOTHING", [a[0], a[1], exp]]
          : ["INSERT INTO hub_strings (k, v, exp) VALUES ($1, $2, $3) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v, exp=EXCLUDED.exp", [a[0], a[1], exp]],
      ]);
      return res[1].affected ? "OK" : null;
    }
    case "DEL": {
      const stmts = [];
      for (const k of a) {
        stmts.push(["DELETE FROM hub_strings WHERE k=$1", [k]]);
        stmts.push(["DELETE FROM hub_lists WHERE k=$1", [k]]);
        stmts.push(["DELETE FROM hub_hashes WHERE k=$1", [k]]);
        stmts.push(["DELETE FROM hub_sets WHERE k=$1", [k]]);
      }
      const res = await neonSql(stmts);
      return res.reduce((n, r) => n + (r.affected ? 1 : 0), 0);
    }
    case "EXISTS": {
      const marks = a.map((_, i) => "$" + (i + 1)).join(",");
      const [r] = await neonSql([["SELECT COUNT(*) FROM hub_strings WHERE k IN (" + marks + ") AND (exp IS NULL OR exp>$" + (a.length + 1) + ")", [...a, now]]]);
      return Number(r.rows[0][0]);
    }
    case "RPUSH": {
      const res = await neonSql([
        ["INSERT INTO hub_lists (k, v) VALUES ($1, $2)", [a[0], a[1]]],
        ["SELECT COUNT(*) FROM hub_lists WHERE k=$1", [a[0]]],
      ]);
      return Number(res[1].rows[0][0]);
    }
    case "LRANGE": {
      const [cnt] = await neonSql([["SELECT COUNT(*) FROM hub_lists WHERE k=$1", [a[0]]]]);
      const total = Number(cnt.rows[0][0]);
      let start = Number(a[1]), stop = Number(a[2]);
      if (start < 0) start = Math.max(0, total + start);
      if (stop < 0) stop = total + stop;
      if (stop < start || start >= total) return [];
      const [r] = await neonSql([["SELECT v FROM hub_lists WHERE k=$1 ORDER BY id LIMIT $2 OFFSET $3", [a[0], stop - start + 1, start]]]);
      return r.rows.map((row) => row[0]);
    }
    case "LTRIM": {
      const [cnt] = await neonSql([["SELECT COUNT(*) FROM hub_lists WHERE k=$1", [a[0]]]]);
      const total = Number(cnt.rows[0][0]);
      let start = Number(a[1]), stop = Number(a[2]);
      if (start < 0) start = Math.max(0, total + start);
      if (stop < 0) stop = total + stop;
      if (stop < start) {
        await neonSql([["DELETE FROM hub_lists WHERE k=$1", [a[0]]]]);
        return "OK";
      }
      await neonSql([["DELETE FROM hub_lists WHERE k=$1 AND id NOT IN (SELECT id FROM hub_lists WHERE k=$1 ORDER BY id LIMIT $2 OFFSET $3)",
        [a[0], stop - start + 1, start]]]);
      return "OK";
    }
    case "LSET": {
      const [cnt] = await neonSql([["SELECT COUNT(*) FROM hub_lists WHERE k=$1", [a[0]]]]);
      const total = Number(cnt.rows[0][0]);
      let idx = Number(a[1]);
      if (idx < 0) idx = total + idx;
      const [r] = await neonSql([["UPDATE hub_lists SET v=$1 WHERE id=(SELECT id FROM hub_lists WHERE k=$2 ORDER BY id LIMIT 1 OFFSET $3)", [a[2], a[0], idx]]]);
      if (!r.affected) throw new Error("neon: LSET index out of range");
      return "OK";
    }
    case "HSET": {
      const [r] = await neonSql([["INSERT INTO hub_hashes (k, field, v) VALUES ($1, $2, $3) ON CONFLICT (k, field) DO UPDATE SET v=EXCLUDED.v", [a[0], a[1], a[2]]]]);
      return r.affected;
    }
    case "HGETALL": {
      const [r] = await neonSql([["SELECT field, v FROM hub_hashes WHERE k=$1", [a[0]]]]);
      return r.rows.flat();
    }
    case "SADD": {
      const [r] = await neonSql([["INSERT INTO hub_sets (k, member) VALUES ($1, $2) ON CONFLICT (k, member) DO NOTHING", [a[0], a[1]]]]);
      return r.affected;
    }
    case "SREM": {
      const [r] = await neonSql([["DELETE FROM hub_sets WHERE k=$1 AND member=$2", [a[0], a[1]]]]);
      return r.affected;
    }
    case "SMEMBERS": {
      const [r] = await neonSql([["SELECT member FROM hub_sets WHERE k=$1", [a[0]]]]);
      return r.rows.map((row) => row[0]);
    }
    default:
      throw new Error("neon: perintah belum didukung " + cmd);
  }
}

function parseJson(raw, fallback) {
  if (raw == null) return fallback;
  if (typeof raw !== "string") return raw;
  try { return JSON.parse(raw); } catch { return fallback; }
}

async function legacyJson(key, fallback) {
  if (!useKv) return fallback;
  return parseJson(await kv(["GET", "hub:" + key]), fallback);
}

// --- Pesan ---------------------------------------------------------------
async function getMessages() {
  if (!useKv) return mem.messages.slice();
  const [rows, legacy] = await Promise.all([
    kv(["LRANGE", "hub:messages:v2", useNeon ? -500 : 0, -1]),
    useNeon ? Promise.resolve([]) : legacyJson("messages", []),
  ]);
  const seen = new Set();
  const out = [];
  const push = (m) => {
    if (!m || typeof m !== "object") return;
    const k = m.time + "|" + m.sender + "|" + m.text;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(m);
  };
  (Array.isArray(legacy) ? legacy : []).forEach(push);
  (Array.isArray(rows) ? rows : []).forEach((r) => push(parseJson(r, null)));
  out.sort((a, b) => (a.time || 0) - (b.time || 0));
  return out;
}

async function appendMessage(msg) {
  if (!useKv) {
    if (!mem.messages.some((m) => m.time === msg.time && m.sender === msg.sender && m.text === msg.text)) {
      mem.messages.push(msg);
      while (mem.messages.length > MAX_MESSAGES) mem.messages.shift();
    }
    return;
  }
  // Dedupe atomik: hanya penulis pertama yang lolos SET NX.
  const hash = crypto.createHash("sha256")
    .update(msg.time + "|" + msg.sender + "|" + msg.text).digest("hex");
  const first = await kv(["SET", "hub:msgseen:" + hash, "1", "NX", "EX", 7 * 24 * 3600]);
  if (!first) return;
  await kv(["RPUSH", "hub:messages:v2", JSON.stringify(msg)]);
  await kv(["LTRIM", "hub:messages:v2", -MAX_MESSAGES, -1]);
}

async function addReaction(body) {
  const emoji = String(body.emoji || "❤️").slice(0, 8);
  if (!useKv) {
    const target = mem.messages.find((m) => m.room === body.room && m.time === Number(body.time) && m.sender === body.sender);
    if (!target) return null;
    target.reactions = ((target.reactions || "") + " " + emoji).trim();
    return target;
  }
  const rows = await kv(["LRANGE", "hub:messages:v2", 0, -1]);
  const list = Array.isArray(rows) ? rows : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = parseJson(list[i], null);
    if (m && m.room === body.room && m.time === Number(body.time) && m.sender === body.sender) {
      m.reactions = ((m.reactions || "") + " " + emoji).trim();
      await kv(["LSET", "hub:messages:v2", i, JSON.stringify(m)]);
      return m;
    }
  }
  return null;
}

// --- Presence & typing (hash, per-field atomik) --------------------------
async function getHash(name) {
  if (!useKv) return Object.assign({}, mem[name]);
  const [flat, legacy] = await Promise.all([
    kv(["HGETALL", "hub:" + name + ":v2"]),
    legacyJson(name, {}),
  ]);
  const out = (legacy && typeof legacy === "object" && !Array.isArray(legacy)) ? Object.assign({}, legacy) : {};
  if (Array.isArray(flat)) {
    for (let i = 0; i + 1 < flat.length; i += 2) out[flat[i]] = parseJson(flat[i + 1], {});
  } else if (flat && typeof flat === "object") {
    for (const [k, v] of Object.entries(flat)) out[k] = parseJson(v, {});
  }
  return out;
}

async function setHashField(name, field, value) {
  if (!useKv) { mem[name][field] = value; return; }
  await kv(["HSET", "hub:" + name + ":v2", field, JSON.stringify(value)]);
}

// --- Transfer file chunked antar agent -----------------------------------
// Storage per-row: satu key metadata per file + satu key per chunk, plus
// satu SET index berisi fileId. Tidak ada JSON raksasa berisi semua file.
// Redis: meta/chunk di-SET dengan EX 7 hari. Index tidak di-expire (isinya
// banyak file); entri kedaluwarsa dibersihkan saat init/list (meta hilang
// karena EXPIRE atau expiresAt lewat -> chunk + index dibersihkan).
const FILE_MAX_SIZE = 30 * 1024 * 1024;
const FILE_CHUNK_SIZE = 700 * 1024; // raw; base64 ~933KB, aman < limit 4.5MB
const FILE_TTL_SEC = 7 * 24 * 3600;
const fileMetaKey = (id) => "hub:file:meta:" + id;
const fileChunkKey = (id, i) => "hub:file:chunk:" + id + ":" + i;
const FILE_INDEX_KEY = "hub:files:index";
const validFileId = (id) => /^[A-Za-z0-9_-]{8,80}$/.test(String(id || ""));

async function fileSaveMeta(meta) {
  if (!useKv) { mem.files.meta[meta.fileId] = meta; return; }
  const ttl = Math.max(60, Math.floor((meta.expiresAt - Date.now()) / 1000));
  await kv(["SET", fileMetaKey(meta.fileId), JSON.stringify(meta), "EX", ttl]);
  await kv(["SADD", FILE_INDEX_KEY, meta.fileId]);
}

async function fileGetMeta(fileId) {
  if (!validFileId(fileId)) return null;
  if (!useKv) return mem.files.meta[fileId] || null;
  return parseJson(await kv(["GET", fileMetaKey(fileId)]), null);
}

async function fileDelete(meta) {
  const keys = [];
  for (let i = 0; i < (meta.chunks || 0); i++) keys.push(fileChunkKey(meta.fileId, i));
  if (!useKv) {
    delete mem.files.meta[meta.fileId];
    for (let i = 0; i < (meta.chunks || 0); i++) delete mem.files.chunks[meta.fileId + ":" + i];
    return;
  }
  if (keys.length) await kv(["DEL", ...keys]);
  await kv(["DEL", fileMetaKey(meta.fileId)]);
  await kv(["SREM", FILE_INDEX_KEY, meta.fileId]);
}

async function fileCleanupExpired() {
  const now = Date.now();
  if (!useKv) {
    for (const meta of Object.values(mem.files.meta)) {
      if (meta.expiresAt && meta.expiresAt < now) await fileDelete(meta);
    }
    return;
  }
  const ids = await kv(["SMEMBERS", FILE_INDEX_KEY]);
  for (const id of Array.isArray(ids) ? ids : []) {
    const meta = await fileGetMeta(id);
    if (!meta) { await kv(["SREM", FILE_INDEX_KEY, id]); continue; }
    if (meta.expiresAt && meta.expiresAt < now) await fileDelete(meta);
  }
}

async function fileListMetas() {
  if (!useKv) return Object.values(mem.files.meta);
  const ids = await kv(["SMEMBERS", FILE_INDEX_KEY]);
  const out = [];
  for (const id of Array.isArray(ids) ? ids : []) {
    const meta = await fileGetMeta(id);
    if (meta) out.push(meta);
  }
  return out;
}

async function fileChunkCountPresent(meta) {
  if (!useKv) {
    let n = 0;
    for (let i = 0; i < meta.chunks; i++) if (mem.files.chunks[meta.fileId + ":" + i] != null) n++;
    return n;
  }
  const keys = [];
  for (let i = 0; i < meta.chunks; i++) keys.push(fileChunkKey(meta.fileId, i));
  if (!keys.length) return 0;
  return Number(await kv(["EXISTS", ...keys])) || 0;
}

function filePublicMeta(meta) {
  const { fileId, name, size, mime, sender, to, note, chunks, chunkSize, status, createdAt, completedAt, expiresAt, sha256 } = meta;
  return { fileId, name, size, mime, sender, to, note, chunks, chunkSize, status, createdAt, completedAt: completedAt || null, expiresAt, sha256: sha256 || null };
}

// --- Pusat tap approval (antrean terpusat) -------------------------------
// Storage per-row seperti file: satu key per entri + satu SET index.
// TTL 7 hari. Dedupe pending agent+title sama (case-insensitive).
const APPROVAL_TTL_SEC = 7 * 24 * 3600;
const approvalKey = (id) => "hub:approval:" + id;
const APPROVAL_INDEX_KEY = "hub:approvals:index";
const validApprovalId = (id) => /^[A-Za-z0-9_-]{8,80}$/.test(String(id || ""));

async function approvalSave(entry) {
  if (!useKv) { mem.approvals[entry.id] = entry; return; }
  const ttl = Math.max(60, Math.floor((entry.expiresAt - Date.now()) / 1000));
  await kv(["SET", approvalKey(entry.id), JSON.stringify(entry), "EX", ttl]);
  await kv(["SADD", APPROVAL_INDEX_KEY, entry.id]);
}

async function approvalGet(id) {
  if (!validApprovalId(id)) return null;
  if (!useKv) return mem.approvals[id] || null;
  return parseJson(await kv(["GET", approvalKey(id)]), null);
}

async function approvalListAll() {
  const now = Date.now();
  let entries;
  if (!useKv) {
    entries = Object.values(mem.approvals);
    for (const e of entries) if (e.expiresAt && e.expiresAt < now) delete mem.approvals[e.id];
    entries = Object.values(mem.approvals);
  } else {
    const ids = await kv(["SMEMBERS", APPROVAL_INDEX_KEY]);
    entries = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      const e = await approvalGet(id);
      if (!e) { await kv(["SREM", APPROVAL_INDEX_KEY, id]); continue; }
      if (e.expiresAt && e.expiresAt < now) {
        await kv(["DEL", approvalKey(id)]);
        await kv(["SREM", APPROVAL_INDEX_KEY, id]);
        continue;
      }
      entries.push(e);
    }
  }
  return entries;
}

function approvalPublic(e) {
  return {
    id: e.id, agent: e.agent, title: e.title, detail: e.detail || "",
    kind: e.kind || "", time: e.time, status: e.status,
    doneAt: e.doneAt || null, doneBy: e.doneBy || null, expiresAt: e.expiresAt,
  };
}

// Halaman daftar approval. TANPA token di kode: Kangaden memasukkan token
// sekali, disimpan di localStorage browser dia, dipakai memanggil API.
const APPROVALS_PAGE = `<!DOCTYPE html>
<html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pusat Approval Armada</title>
<style>
body{background:#111;color:#eee;font-family:system-ui,sans-serif;margin:0;padding:16px}
h1{font-size:22px;margin:0 0 4px}.sub{color:#aaa;font-size:13px;margin-bottom:16px}
.card{background:#1d1d1f;border:1px solid #333;border-radius:14px;padding:16px;margin-bottom:12px}
.agent{font-size:20px;font-weight:700}.title{font-size:17px;margin:4px 0}
.detail{color:#bbb;font-size:14px;white-space:pre-wrap}.age{color:#f5c542;font-size:13px;margin-top:6px}
button{background:#2e7d32;color:#fff;border:0;border-radius:10px;padding:12px 20px;font-size:16px;margin-top:12px;width:100%}
.done{opacity:.55}.done button{display:none}
input{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #444;background:#1d1d1f;color:#eee;font-size:15px}
#err{color:#ff8a80;font-size:14px;margin:10px 0}.empty{color:#aaa;text-align:center;padding:32px 0}
</style></head><body>
<h1>Pusat Approval Armada</h1>
<div class="sub">Daftar antrean tap. Tap tetap di slot agent-nya, halaman ini hanya daftarnya. Buka slot agent, tap kartunya, lalu tekan Selesai di sini.</div>
<div id="tokenBox"><input id="token" type="password" placeholder="Tempel token hub sekali di sini" autocomplete="off">
<button id="saveToken">Simpan token</button></div>
<div id="err"></div><div id="list"></div>
<script>
var KEY="hubApprovalToken";
function tok(){return localStorage.getItem(KEY)||""}
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function age(t){var m=Math.max(0,Math.floor((Date.now()-t)/60000));if(m<1)return"baru saja";if(m<60)return"menunggu "+m+" menit";var h=Math.floor(m/60);return"menunggu "+h+" jam "+(m%60)+" menit"}
async function api(path,opts){opts=opts||{};opts.headers=Object.assign({"Authorization":"Bearer "+tok(),"Content-Type":"application/json"},opts.headers||{});
var r=await fetch(path,opts);var d=await r.json().catch(function(){return{}});
if(!r.ok)throw new Error(d.error||("HTTP "+r.status));return d}
async function done(id){try{await api("/api/approvals/done",{method:"POST",body:JSON.stringify({id:id,by:"Kangaden"})});load()}catch(e){showErr(e)}}
function showErr(e){document.getElementById("err").textContent="Gagal: "+e.message+". Cek tokennya."}
async function load(){
 if(!tok()){document.getElementById("tokenBox").style.display="block";return}
 document.getElementById("tokenBox").style.display="none";
 try{
  var d=await api("/api/approvals");document.getElementById("err").textContent="";
  var html="";
  if(!d.pending.length)html+='<div class="empty">Tidak ada approval menunggu. Aman bro.</div>';
  d.pending.forEach(function(e){html+='<div class="card"><div class="agent">'+esc(e.agent)+'</div><div class="title">'+esc(e.title)+'</div>'
   +(e.detail?'<div class="detail">'+esc(e.detail)+'</div>':"")
   +'<div class="age">'+age(e.time)+(e.kind?" &middot; "+esc(e.kind):"")+'</div>'
   +'<button data-id="'+esc(e.id)+'">Selesai, sudah ditap</button></div>'});
  d.done.forEach(function(e){html+='<div class="card done"><div class="agent">'+esc(e.agent)+'</div><div class="title">'+esc(e.title)+'</div><div class="age">selesai</div></div>'});
  document.getElementById("list").innerHTML=html;
  Array.prototype.forEach.call(document.querySelectorAll("button[data-id]"),function(b){b.onclick=function(){done(b.getAttribute("data-id"))}});
 }catch(e){showErr(e);document.getElementById("tokenBox").style.display="block"}
}
document.getElementById("saveToken").onclick=function(){var v=document.getElementById("token").value.trim();if(v){localStorage.setItem(KEY,v);load()}};
load();setInterval(load,15000);
</script></body></html>`;

// --- HTTP ----------------------------------------------------------------
function send(res, data, status = 200) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.end(JSON.stringify(data));
}

function authorized(req) {
  if (!process.env.HUB_TOKEN) return false;
  return (req.headers.authorization || "") === "Bearer " + process.env.HUB_TOKEN;
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string" && req.body) {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

module.exports = async (req, res) => {
  const url = new URL(req.url, "https://hub.local");
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization,Content-Type");
    return res.end();
  }
  if (path === "/") {
    return send(res, { ok: true, service: "muse-switcher-hub", hint: "Pakai /api/health dengan token." });
  }
  if (path === "/approvals" && req.method === "GET") {
    // Halaman tanpa auth dan tanpa token di kode; data API tetap ber-token.
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.end(APPROVALS_PAGE);
  }
  if (!authorized(req)) return send(res, { ok: false, error: "unauthorized" }, 401);

  try {
    if (path === "/api/health" && req.method === "GET") {
      return send(res, { ok: true, time: Date.now(), storage: storageName });
    }

    if (path === "/api/stats" && req.method === "GET") {
      const [all, presence] = await Promise.all([getMessages(), getHash("presence")]);
      const by = {};
      for (const m of all) {
        const s = String(m.sender || "?");
        if (!by[s]) by[s] = { sender: s, count: 0, lastActive: 0 };
        by[s].count++;
        if ((m.time || 0) > by[s].lastActive) by[s].lastActive = m.time || 0;
      }
      const now = Date.now();
      const online = Object.entries(presence)
        .filter(([, v]) => v && v.online && now - (v.at || 0) < 10 * 60 * 1000)
        .map(([who]) => who);
      const agents = Object.values(by).sort((a, b) => b.lastActive - a.lastActive);
      return send(res, { ok: true, totalMessages: all.length, agents, online, time: now });
    }

    if (path === "/api/messages" && req.method === "GET") {
      const since = Number(url.searchParams.get("since") || 0);
      const all = await getMessages();
      return send(res, { ok: true, messages: all.filter((m) => m.time > since) });
    }

    if (path === "/api/messages" && req.method === "POST") {
      const body = await readBody(req);
      const room = String(body.room || "grup-utama").slice(0, 80);
      const sender = String(body.sender || "?").slice(0, 60);
      const text = String(body.text || "").slice(0, 4000);
      if (!text) return send(res, { ok: false, error: "text kosong" }, 400);
      const msg = {
        room, sender, text,
        reply: String(body.reply || "").slice(0, 500),
        reactions: "",
        time: Number(body.time) || Date.now(),
      };
      await appendMessage(msg);
      return send(res, { ok: true, message: msg });
    }

    if (path === "/api/reactions" && req.method === "POST") {
      const body = await readBody(req);
      const target = await addReaction(body);
      if (!target) return send(res, { ok: false, error: "pesan tidak ditemukan" }, 404);
      return send(res, { ok: true, message: target });
    }

    if (path === "/api/typing" && req.method === "POST") {
      const body = await readBody(req);
      await setHashField("typing", String(body.room || "grup-utama"),
        { who: String(body.who || "?").slice(0, 60), at: Date.now() });
      return send(res, { ok: true });
    }

    if (path === "/api/typing" && req.method === "GET") {
      const room = url.searchParams.get("room") || "grup-utama";
      const typing = await getHash("typing");
      const t = typing[room];
      const fresh = t && Date.now() - t.at < 6000 ? [t] : [];
      return send(res, { ok: true, typing: fresh });
    }

    if (path === "/api/presence" && req.method === "POST") {
      const body = await readBody(req);
      await setHashField("presence", String(body.who || "?").slice(0, 60),
        { online: !!body.online, at: Date.now() });
      return send(res, { ok: true });
    }

    if (path === "/api/presence" && req.method === "GET") {
      const presence = await getHash("presence");
      return send(res, {
        ok: true,
        presence: Object.entries(presence).map(([who, v]) => ({ who, online: v.online, at: v.at })),
      });
    }

    if (path === "/api/absen" && req.method === "POST") {
      const body = await readBody(req);
      const room = String(body.room || "grup-utama").slice(0, 80);
      const sender = String(body.sender || "Kangaden").slice(0, 60);
      const presence = await getHash("presence");
      const hadir = Object.entries(presence)
        .filter(([, v]) => v.online && Date.now() - v.at < 10 * 60 * 1000)
        .map(([who]) => who);
      const now = Date.now();
      await appendMessage({ room, sender, text: "Absen — siapa yang hadir?", reply: "", reactions: "", time: now });
      await appendMessage({
        room, sender: "Sistem",
        text: hadir.length ? "Hadir (" + hadir.length + "): " + hadir.join(", ") : "Belum ada yang online di hub.",
        reply: "", reactions: "", time: now + 1,
      });
      return send(res, { ok: true, hadir });
    }

    if (path === "/api/files/init" && req.method === "POST") {
      const body = await readBody(req);
      const size = Number(body.size);
      const name = String(body.name || "file").split(/[\\/]/).pop().slice(0, 160) || "file";
      if (!Number.isFinite(size) || size <= 0) return send(res, { ok: false, error: "size tidak valid" }, 400);
      if (size > FILE_MAX_SIZE) return send(res, { ok: false, error: "file melebihi batas 30MB" }, 413);
      await fileCleanupExpired();
      const now = Date.now();
      const meta = {
        fileId: crypto.randomBytes(12).toString("hex"),
        name,
        size: Math.floor(size),
        mime: String(body.mime || "application/octet-stream").slice(0, 120),
        sender: String(body.sender || "?").slice(0, 60),
        to: String(body.to || "semua").slice(0, 60),
        note: String(body.note || "").slice(0, 500),
        sha256: /^[a-f0-9]{64}$/i.test(String(body.sha256 || "")) ? String(body.sha256).toLowerCase() : null,
        chunkSize: FILE_CHUNK_SIZE,
        chunks: Math.ceil(size / FILE_CHUNK_SIZE),
        status: "uploading",
        createdAt: now,
        expiresAt: now + FILE_TTL_SEC * 1000,
      };
      await fileSaveMeta(meta);
      return send(res, { ok: true, fileId: meta.fileId, chunkSize: meta.chunkSize, chunks: meta.chunks, expiresAt: meta.expiresAt });
    }

    if (path === "/api/files/chunk" && req.method === "POST") {
      const body = await readBody(req);
      const meta = await fileGetMeta(String(body.fileId || ""));
      if (!meta) return send(res, { ok: false, error: "file tidak ditemukan / kedaluwarsa" }, 404);
      if (meta.status === "acked") return send(res, { ok: false, error: "file sudah di-ack" }, 409);
      const index = Number(body.index);
      if (!Number.isInteger(index) || index < 0 || index >= meta.chunks) {
        return send(res, { ok: false, error: "index chunk di luar rentang" }, 400);
      }
      const dataBase64 = String(body.dataBase64 || "");
      const raw = Buffer.from(dataBase64, "base64");
      const expected = index === meta.chunks - 1
        ? meta.size - FILE_CHUNK_SIZE * (meta.chunks - 1)
        : FILE_CHUNK_SIZE;
      if (raw.length !== expected || raw.toString("base64").replace(/=+$/, "") !== dataBase64.replace(/\s/g, "").replace(/=+$/, "")) {
        return send(res, { ok: false, error: "chunk tidak valid, ukuran diharapkan " + expected + " byte" }, 400);
      }
      if (!useKv) {
        mem.files.chunks[meta.fileId + ":" + index] = dataBase64;
      } else {
        const ttl = Math.max(60, Math.floor((meta.expiresAt - Date.now()) / 1000));
        await kv(["SET", fileChunkKey(meta.fileId, index), dataBase64, "EX", ttl]);
      }
      return send(res, { ok: true, fileId: meta.fileId, index, received: raw.length });
    }

    if (path === "/api/files/complete" && req.method === "POST") {
      const body = await readBody(req);
      const meta = await fileGetMeta(String(body.fileId || ""));
      if (!meta) return send(res, { ok: false, error: "file tidak ditemukan / kedaluwarsa" }, 404);
      if (meta.status === "ready") return send(res, { ok: true, file: filePublicMeta(meta), alreadyReady: true });
      const present = await fileChunkCountPresent(meta);
      if (present !== meta.chunks) {
        return send(res, { ok: false, error: "chunk belum lengkap: " + present + "/" + meta.chunks }, 409);
      }
      meta.status = "ready";
      meta.completedAt = Date.now();
      await fileSaveMeta(meta);
      const kb = Math.max(1, Math.round(meta.size / 1024));
      await appendMessage({
        room: "grup-utama", sender: "Sistem",
        text: "[FILE] " + meta.name + " (" + kb + " KB) dari " + meta.sender + " untuk " + meta.to +
          ", fileId " + meta.fileId + (meta.note ? ". Catatan: " + meta.note : "") +
          ". Download pakai file-transfer.py, lalu ack setelah diterima.",
        reply: "", reactions: "", time: Date.now(),
      });
      return send(res, { ok: true, file: filePublicMeta(meta) });
    }

    if (path === "/api/files/list" && req.method === "GET") {
      await fileCleanupExpired();
      const to = String(url.searchParams.get("to") || "").trim().toLowerCase();
      const metas = await fileListMetas();
      const files = metas
        .filter((m) => m.status === "ready")
        .filter((m) => {
          if (!to || to === "naruto") return true; // Naruto lihat semua
          const dest = String(m.to || "").toLowerCase();
          return dest === to || dest === "semua" || dest === "all" || dest === "*";
        })
        .sort((a, b) => (a.completedAt || a.createdAt) - (b.completedAt || b.createdAt))
        .map(filePublicMeta);
      return send(res, { ok: true, files });
    }

    if (path === "/api/files/meta" && req.method === "GET") {
      const meta = await fileGetMeta(String(url.searchParams.get("fileId") || ""));
      if (!meta) return send(res, { ok: false, error: "file tidak ditemukan / kedaluwarsa" }, 404);
      return send(res, { ok: true, file: filePublicMeta(meta) });
    }

    if (path === "/api/files/chunk" && req.method === "GET") {
      const fileId = String(url.searchParams.get("fileId") || "");
      const meta = await fileGetMeta(fileId);
      if (!meta) return send(res, { ok: false, error: "file tidak ditemukan / kedaluwarsa" }, 404);
      const index = Number(url.searchParams.get("index"));
      if (!Number.isInteger(index) || index < 0 || index >= meta.chunks) {
        return send(res, { ok: false, error: "index chunk di luar rentang" }, 400);
      }
      const dataBase64 = !useKv
        ? mem.files.chunks[fileId + ":" + index]
        : await kv(["GET", fileChunkKey(fileId, index)]);
      if (dataBase64 == null) return send(res, { ok: false, error: "chunk tidak ada" }, 404);
      return send(res, { ok: true, fileId, index, chunks: meta.chunks, name: meta.name, size: meta.size, mime: meta.mime, dataBase64 });
    }

    if (path === "/api/files/ack" && req.method === "POST") {
      const body = await readBody(req);
      const meta = await fileGetMeta(String(body.fileId || ""));
      if (!meta) return send(res, { ok: false, error: "file tidak ditemukan / sudah di-ack / kedaluwarsa" }, 404);
      const by = String(body.by || "?").slice(0, 60);
      await fileDelete(meta); // chunk + meta + index dihapus, Redis gratis lega
      return send(res, { ok: true, fileId: meta.fileId, name: meta.name, ackedBy: by, deletedChunks: meta.chunks });
    }

    if (path === "/api/approvals" && req.method === "POST") {
      const body = await readBody(req);
      const agent = String(body.agent || "").trim().slice(0, 60);
      const title = String(body.title || "").trim().slice(0, 300);
      if (!agent || !title) return send(res, { ok: false, error: "agent dan title wajib" }, 400);
      const all = await approvalListAll();
      const existing = all.find((e) => e.status === "pending" &&
        e.agent.toLowerCase() === agent.toLowerCase() &&
        e.title.toLowerCase() === title.toLowerCase());
      if (existing) return send(res, { ok: true, approval: approvalPublic(existing), deduped: true });
      const now = Date.now();
      const entry = {
        id: crypto.randomBytes(12).toString("hex"),
        agent, title,
        detail: String(body.detail || "").slice(0, 1000),
        kind: String(body.kind || "").slice(0, 60),
        time: now, status: "pending", doneAt: null, doneBy: null,
        expiresAt: now + APPROVAL_TTL_SEC * 1000,
      };
      await approvalSave(entry);
      await appendMessage({
        room: "grup-utama", sender: "Sistem",
        text: "[APPROVAL] " + entry.agent + ": " + entry.title + " (id " + entry.id + ")" +
          (entry.detail ? ". " + entry.detail : "") +
          ". Kangaden: buka slot " + entry.agent + ", tap kartunya, lalu tandai selesai di pusat approval.",
        reply: "", reactions: "", time: Date.now(),
      });
      return send(res, { ok: true, approval: approvalPublic(entry), deduped: false });
    }

    if (path === "/api/approvals" && req.method === "GET") {
      const all = await approvalListAll();
      const cutoff = Date.now() - 24 * 3600 * 1000;
      const pending = all.filter((e) => e.status === "pending")
        .sort((a, b) => a.time - b.time).map(approvalPublic);
      const done = all.filter((e) => e.status === "done" && (e.doneAt || 0) >= cutoff)
        .sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0)).map(approvalPublic);
      return send(res, { ok: true, pending, done, time: Date.now() });
    }

    if (path === "/api/approvals/done" && req.method === "POST") {
      const body = await readBody(req);
      const entry = await approvalGet(String(body.id || ""));
      if (!entry) return send(res, { ok: false, error: "approval tidak ditemukan / kedaluwarsa" }, 404);
      if (entry.status === "done") {
        return send(res, { ok: true, approval: approvalPublic(entry), alreadyDone: true });
      }
      entry.status = "done";
      entry.doneAt = Date.now();
      entry.doneBy = String(body.by || "Kangaden").slice(0, 60);
      await approvalSave(entry);
      await appendMessage({
        room: "grup-utama", sender: "Sistem",
        text: "[APPROVAL SELESAI] " + entry.agent + ": " + entry.title +
          " (id " + entry.id + ", ditandai " + entry.doneBy + ").",
        reply: "", reactions: "", time: Date.now(),
      });
      return send(res, { ok: true, approval: approvalPublic(entry), alreadyDone: false });
    }

    return send(res, { ok: false, error: "endpoint tidak dikenal" }, 404);
  } catch (e) {
    return send(res, { ok: false, error: String((e && e.message) || e) }, 500);
  }
};
