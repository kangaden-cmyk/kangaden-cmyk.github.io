// Muse Switcher Hub — Cloudflare Worker (gratis)
// Perantara sinkron chat antar perangkat aplikasi Muse Switcher Kangaden.
// Penyimpanan: Workers KV (binding HUB_KV). Autentikasi: Bearer token (secret HUB_TOKEN).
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

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}

function authorized(request, env) {
  if (!env.HUB_TOKEN) return false;
  const h = request.headers.get("Authorization") || "";
  return h === "Bearer " + env.HUB_TOKEN;
}

async function getJson(env, key, fallback) {
  const raw = await env.HUB_KV.get(key);
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}
async function putJson(env, key, value) {
  await env.HUB_KV.put(key, JSON.stringify(value));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
          "Access-Control-Allow-Headers": "Authorization,Content-Type",
        },
      });
    }
    if (path === "/") {
      return json({ ok: true, service: "muse-switcher-hub", hint: "Pakai /api/health dengan token." });
    }
    if (!authorized(request, env)) return json({ ok: false, error: "unauthorized" }, 401);

    try {
      if (path === "/api/health" && request.method === "GET") {
        return json({ ok: true, time: Date.now() });
      }

      if (path === "/api/messages" && request.method === "GET") {
        const since = Number(url.searchParams.get("since") || 0);
        const all = await getJson(env, "messages", []);
        return json({ ok: true, messages: all.filter((m) => m.time > since) });
      }

      if (path === "/api/messages" && request.method === "POST") {
        const body = await request.json();
        const room = String(body.room || "grup-utama").slice(0, 80);
        const sender = String(body.sender || "?").slice(0, 60);
        const text = String(body.text || "").slice(0, 4000);
        if (!text) return json({ ok: false, error: "text kosong" }, 400);
        const msg = {
          room, sender, text,
          reply: String(body.reply || "").slice(0, 500),
          reactions: "",
          time: Number(body.time) || Date.now(),
        };
        const all = await getJson(env, "messages", []);
        // anti duplikat sederhana
        if (!all.some((m) => m.time === msg.time && m.sender === msg.sender && m.text === msg.text)) {
          all.push(msg);
          while (all.length > MAX_MESSAGES) all.shift();
          await putJson(env, "messages", all);
        }
        return json({ ok: true, message: msg });
      }

      if (path === "/api/reactions" && request.method === "POST") {
        const body = await request.json();
        const all = await getJson(env, "messages", []);
        const target = all.find((m) => m.room === body.room && m.time === Number(body.time) && m.sender === body.sender);
        if (!target) return json({ ok: false, error: "pesan tidak ditemukan" }, 404);
        const emoji = String(body.emoji || "❤️").slice(0, 8);
        target.reactions = (target.reactions + " " + emoji).trim();
        await putJson(env, "messages", all);
        return json({ ok: true, message: target });
      }

      if (path === "/api/typing" && request.method === "POST") {
        const body = await request.json();
        const typing = await getJson(env, "typing", {});
        typing[String(body.room || "grup-utama")] = { who: String(body.who || "?").slice(0, 60), at: Date.now() };
        await putJson(env, "typing", typing);
        return json({ ok: true });
      }

      if (path === "/api/typing" && request.method === "GET") {
        const room = url.searchParams.get("room") || "grup-utama";
        const typing = await getJson(env, "typing", {});
        const t = typing[room];
        const fresh = t && Date.now() - t.at < 6000 ? [t] : [];
        return json({ ok: true, typing: fresh });
      }

      if (path === "/api/presence" && request.method === "POST") {
        const body = await request.json();
        const presence = await getJson(env, "presence", {});
        presence[String(body.who || "?").slice(0, 60)] = { online: !!body.online, at: Date.now() };
        await putJson(env, "presence", presence);
        return json({ ok: true });
      }

      if (path === "/api/presence" && request.method === "GET") {
        const presence = await getJson(env, "presence", {});
        return json({
          ok: true,
          presence: Object.entries(presence).map(([who, v]) => ({ who, online: v.online, at: v.at })),
        });
      }

      if (path === "/api/absen" && request.method === "POST") {
        const body = await request.json();
        const room = String(body.room || "grup-utama").slice(0, 80);
        const sender = String(body.sender || "Kangaden").slice(0, 60);
        const presence = await getJson(env, "presence", {});
        const hadir = Object.entries(presence)
          .filter(([, v]) => v.online && Date.now() - v.at < 10 * 60 * 1000)
          .map(([who]) => who);
        const all = await getJson(env, "messages", []);
        const now = Date.now();
        all.push({ room, sender, text: "Absen — siapa yang hadir?", reply: "", reactions: "", time: now });
        all.push({
          room, sender: "Sistem",
          text: hadir.length ? "Hadir (" + hadir.length + "): " + hadir.join(", ") : "Belum ada yang online di hub.",
          reply: "", reactions: "", time: now + 1,
        });
        while (all.length > MAX_MESSAGES) all.shift();
        await putJson(env, "messages", all);
        return json({ ok: true, hadir });
      }

      return json({ ok: false, error: "endpoint tidak dikenal" }, 404);
    } catch (e) {
      return json({ ok: false, error: String(e && e.message || e) }, 500);
    }
  },
};
