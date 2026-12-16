// Muse Switcher Hub — Vercel Serverless Function (gratis)
// Perantara sinkron chat antar perangkat aplikasi Muse Switcher Kangaden.
// API sama persis dengan versi Cloudflare (hub/) dan Deno (hub-deno/),
// jadi aplikasi Android tidak perlu diubah. Autentikasi: Bearer token (env HUB_TOKEN).
//
// Penyimpanan:
// - Kalau Upstash Redis / Vercel KV tersambung (env KV_REST_API_URL +
//   KV_REST_API_TOKEN, atau UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN),
//   pesan tersimpan permanen di sana.
// - Kalau tidak, pakai memori instance (globalThis): deploy langsung jalan
//   tanpa langkah tambahan, tapi pesan di hub hilang saat instance dingin
//   dan bisa beda antar instance. Salinan lokal di aplikasi tetap aman.
//
// Endpoint:
//   GET  /api/health                  -> {ok:true}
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

const MAX_MESSAGES = 2000;

const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
const useKv = !!(KV_URL && KV_TOKEN);

if (!globalThis.__hubStore) globalThis.__hubStore = {};
const mem = globalThis.__hubStore;

async function kv(command) {
  const r = await fetch(KV_URL, {
    method: "POST",
    headers: { Authorization: "Bearer " + KV_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(command),
  });
  const data = await r.json();
  return data.result;
}

async function getJson(key, fallback) {
  if (useKv) {
    const raw = await kv(["GET", "hub:" + key]);
    if (!raw) return fallback;
    try { return JSON.parse(raw); } catch { return fallback; }
  }
  return key in mem ? mem[key] : fallback;
}

async function putJson(key, value) {
  if (useKv) {
    await kv(["SET", "hub:" + key, JSON.stringify(value)]);
  } else {
    mem[key] = value;
  }
}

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
      return send(res, { ok: true, time: Date.now() });
    }

    if (path === "/api/messages" && req.method === "GET") {
      const since = Number(url.searchParams.get("since") || 0);
      const all = await getJson("messages", []);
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
      const all = await getJson("messages", []);
      if (!all.some((m) => m.time === msg.time && m.sender === msg.sender && m.text === msg.text)) {
        all.push(msg);
        while (all.length > MAX_MESSAGES) all.shift();
        await putJson("messages", all);
      }
      return send(res, { ok: true, message: msg });
    }

    if (path === "/api/reactions" && req.method === "POST") {
      const body = await readBody(req);
      const all = await getJson("messages", []);
      const target = all.find((m) => m.room === body.room && m.time === Number(body.time) && m.sender === body.sender);
      if (!target) return send(res, { ok: false, error: "pesan tidak ditemukan" }, 404);
      const emoji = String(body.emoji || "❤️").slice(0, 8);
      target.reactions = (target.reactions + " " + emoji).trim();
      await putJson("messages", all);
      return send(res, { ok: true, message: target });
    }

    if (path === "/api/typing" && req.method === "POST") {
      const body = await readBody(req);
      const typing = await getJson("typing", {});
      typing[String(body.room || "grup-utama")] = { who: String(body.who || "?").slice(0, 60), at: Date.now() };
      await putJson("typing", typing);
      return send(res, { ok: true });
    }

    if (path === "/api/typing" && req.method === "GET") {
      const room = url.searchParams.get("room") || "grup-utama";
      const typing = await getJson("typing", {});
      const t = typing[room];
      const fresh = t && Date.now() - t.at < 6000 ? [t] : [];
      return send(res, { ok: true, typing: fresh });
    }

    if (path === "/api/presence" && req.method === "POST") {
      const body = await readBody(req);
      const presence = await getJson("presence", {});
      presence[String(body.who || "?").slice(0, 60)] = { online: !!body.online, at: Date.now() };
      await putJson("presence", presence);
      return send(res, { ok: true });
    }

    if (path === "/api/presence" && req.method === "GET") {
      const presence = await getJson("presence", {});
      return send(res, {
        ok: true,
        presence: Object.entries(presence).map(([who, v]) => ({ who, online: v.online, at: v.at })),
      });
    }

    if (path === "/api/absen" && req.method === "POST") {
      const body = await readBody(req);
      const room = String(body.room || "grup-utama").slice(0, 80);
      const sender = String(body.sender || "Kangaden").slice(0, 60);
      const presence = await getJson("presence", {});
      const hadir = Object.entries(presence)
        .filter(([, v]) => v.online && Date.now() - v.at < 10 * 60 * 1000)
        .map(([who]) => who);
      const all = await getJson("messages", []);
      const now = Date.now();
      all.push({ room, sender, text: "Absen — siapa yang hadir?", reply: "", reactions: "", time: now });
      all.push({
        room, sender: "Sistem",
        text: hadir.length ? "Hadir (" + hadir.length + "): " + hadir.join(", ") : "Belum ada yang online di hub.",
        reply: "", reactions: "", time: now + 1,
      });
      while (all.length > MAX_MESSAGES) all.shift();
      await putJson("messages", all);
      return send(res, { ok: true, hadir });
    }

    return send(res, { ok: false, error: "endpoint tidak dikenal" }, 404);
  } catch (e) {
    return send(res, { ok: false, error: String((e && e.message) || e) }, 500);
  }
};
