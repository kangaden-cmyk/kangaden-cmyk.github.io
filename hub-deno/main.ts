// Muse Switcher Hub — Deno Deploy (gratis, login GitHub)
// Perantara sinkron chat antar perangkat aplikasi Muse Switcher Kangaden.
// Penyimpanan: Deno KV. Autentikasi: Bearer token (env HUB_TOKEN).
// API sama persis dengan versi Cloudflare Worker, APK tidak perlu diubah.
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
const kv = await Deno.openKv();
const HUB_TOKEN = Deno.env.get("HUB_TOKEN") ?? "";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}

function authorized(request: Request): boolean {
  if (!HUB_TOKEN) return false;
  return (request.headers.get("Authorization") || "") === "Bearer " + HUB_TOKEN;
}

// deno-lint-ignore no-explicit-any
async function getJson(key: string, fallback: any): Promise<any> {
  const entry = await kv.get(["hub", key]);
  return entry.value ?? fallback;
}
// deno-lint-ignore no-explicit-any
async function putJson(key: string, value: any): Promise<void> {
  await kv.set(["hub", key], value);
}

Deno.serve(async (request: Request) => {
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
  if (!authorized(request)) return json({ ok: false, error: "unauthorized" }, 401);

  try {
    if (path === "/api/health" && request.method === "GET") {
      return json({ ok: true, time: Date.now() });
    }

    if (path === "/api/messages" && request.method === "GET") {
      const since = Number(url.searchParams.get("since") || 0);
      const all = await getJson("messages", []);
      // deno-lint-ignore no-explicit-any
      return json({ ok: true, messages: all.filter((m: any) => m.time > since) });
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
      const all = await getJson("messages", []);
      // deno-lint-ignore no-explicit-any
      if (!all.some((m: any) => m.time === msg.time && m.sender === msg.sender && m.text === msg.text)) {
        all.push(msg);
        while (all.length > MAX_MESSAGES) all.shift();
        await putJson("messages", all);
      }
      return json({ ok: true, message: msg });
    }

    if (path === "/api/reactions" && request.method === "POST") {
      const body = await request.json();
      const all = await getJson("messages", []);
      // deno-lint-ignore no-explicit-any
      const target = all.find((m: any) => m.room === body.room && m.time === Number(body.time) && m.sender === body.sender);
      if (!target) return json({ ok: false, error: "pesan tidak ditemukan" }, 404);
      const emoji = String(body.emoji || "❤️").slice(0, 8);
      target.reactions = (target.reactions + " " + emoji).trim();
      await putJson("messages", all);
      return json({ ok: true, message: target });
    }

    if (path === "/api/typing" && request.method === "POST") {
      const body = await request.json();
      const typing = await getJson("typing", {});
      typing[String(body.room || "grup-utama")] = { who: String(body.who || "?").slice(0, 60), at: Date.now() };
      await putJson("typing", typing);
      return json({ ok: true });
    }

    if (path === "/api/typing" && request.method === "GET") {
      const room = url.searchParams.get("room") || "grup-utama";
      const typing = await getJson("typing", {});
      const t = typing[room];
      const fresh = t && Date.now() - t.at < 6000 ? [t] : [];
      return json({ ok: true, typing: fresh });
    }

    if (path === "/api/presence" && request.method === "POST") {
      const body = await request.json();
      const presence = await getJson("presence", {});
      presence[String(body.who || "?").slice(0, 60)] = { online: !!body.online, at: Date.now() };
      await putJson("presence", presence);
      return json({ ok: true });
    }

    if (path === "/api/presence" && request.method === "GET") {
      const presence = await getJson("presence", {});
      return json({
        ok: true,
        // deno-lint-ignore no-explicit-any
        presence: Object.entries(presence).map(([who, v]: [string, any]) => ({ who, online: v.online, at: v.at })),
      });
    }

    if (path === "/api/absen" && request.method === "POST") {
      const body = await request.json();
      const room = String(body.room || "grup-utama").slice(0, 80);
      const sender = String(body.sender || "Kangaden").slice(0, 60);
      const presence = await getJson("presence", {});
      const hadir = Object.entries(presence)
        // deno-lint-ignore no-explicit-any
        .filter(([, v]: [string, any]) => v.online && Date.now() - v.at < 10 * 60 * 1000)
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
      return json({ ok: true, hadir });
    }

    return json({ ok: false, error: "endpoint tidak dikenal" }, 404);
  } catch (e) {
    return json({ ok: false, error: String((e as Error)?.message || e) }, 500);
  }
});
