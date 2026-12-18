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
//
// Catatan jujur: hub hanya meneruskan/menyimpan pesan aplikasi.
// Hub TIDAK menghubungkan akun Muse satu sama lain secara otomatis.

const crypto = require("crypto");

const MAX_MESSAGES = 2000;

const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
const useKv = !!(KV_URL && KV_TOKEN);

if (!globalThis.__hubStore) globalThis.__hubStore = {};
const mem = globalThis.__hubStore;
if (!Array.isArray(mem.messages)) mem.messages = [];
if (!mem.presence || typeof mem.presence !== "object") mem.presence = {};
if (!mem.typing || typeof mem.typing !== "object") mem.typing = {};

async function kv(command) {
  const r = await fetch(KV_URL, {
    method: "POST",
    headers: { Authorization: "Bearer " + KV_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(command),
  });
  const data = await r.json();
  if (data && data.error) throw new Error("redis: " + data.error);
  return data.result;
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
    kv(["LRANGE", "hub:messages:v2", 0, -1]),
    legacyJson("messages", []),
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
  if (!authorized(req)) return send(res, { ok: false, error: "unauthorized" }, 401);

  try {
    if (path === "/api/health" && req.method === "GET") {
      return send(res, { ok: true, time: Date.now(), storage: useKv ? "redis" : "memory" });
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

    return send(res, { ok: false, error: "endpoint tidak dikenal" }, 404);
  } catch (e) {
    return send(res, { ok: false, error: String((e && e.message) || e) }, 500);
  }
};
