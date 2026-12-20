// LINE 官方帳號中繼 Worker
// 用途：接收 LINE Messaging API webhook，存進 D1，再通知 Agent 抓取。
// 需要的綁定（wrangler.toml 或 Cloudflare 後台設定）：
//   D1 綁定名：DB
//   Secrets：LINE_CHANNEL_SECRET（LINE Developers Console 的 Channel secret）
//            RELAY_SHARED_SECRET（自己隨機產生一組長字串，給 Agent 輪詢用）
//            LINE_CHANNEL_ACCESS_TOKEN（選填，啟用秒回）
//   即時通知：AGENT_WEBHOOK_URL、AGENT_WEBHOOK_TOKEN
//
// 端點：
//   POST /webhook  LINE 呼叫，驗 x-line-signature 後把 events 存進 D1
//   GET  /pending  Agent 呼叫（header: x-relay-secret），回傳未處理 events
//   POST /ack      Agent 呼叫（header: x-relay-secret），body: {"ids":["webhookEventId",...]}，刪除已處理
//   GET  /health   健康檢查

const MAX_EVENTS = 100;
const RETENTION_HOURS = 24;
const cutoff = () => Date.now() - RETENTION_HOURS * 60 * 60 * 1000;

function accepted(event) {
  if (event.type !== "message") return false;
  const source = event.source?.type;
  if (source === "user") return true;
  if (source !== "group" && source !== "room") return false;
  const mentions = event.message?.mention?.mentionees;
  return Array.isArray(mentions) && mentions.some(m => m?.isSelf === true);
}

async function replyBatch(env, events) {
  const tokens = events.map(event => event.replyToken).filter(validId);
  if (!tokens.length) return;

  let text = "收到，我先記下來，處理好再回你";
  if (env.CONFIG) {
    try {
      const settings = await env.CONFIG.get("auto_reply", "json");
      if (settings?.enabled === false) return;
      if (settings?.enabled !== true || !validId(settings.text) || settings.text.length > 5000) {
        console.warn("Missing or invalid auto_reply configuration");
        return;
      }
      text = settings.text;
    } catch {
      console.warn("Unable to read auto_reply configuration");
      return;
    }
  }
  await Promise.all(tokens.map(token => reply(env.LINE_CHANNEL_ACCESS_TOKEN, token, text)));
}

async function reply(token, replyToken, text) {
  try {
    const response = await fetch("https://api.line.me/v2/bot/message/reply", {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        replyToken,
        messages: [{ type: "text", text }],
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) console.warn("LINE reply failed", response.status);
    await response.body?.cancel();
  } catch {
    console.warn("LINE reply failed");
  }
}

function validId(id) {
  return typeof id === "string" && id.trim().length > 0;
}

async function verifySignature(secret, bodyText, signature) {
  if (!signature) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(bodyText));
  const expected = btoa(String.fromCharCode(...new Uint8Array(sig)));
  // 簡單常數時間比較
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  }
  return diff === 0;
}

async function readPending(db) {
  const { results } = await db.prepare(
    "SELECT received_at, payload FROM pending_events WHERE received_at > ? ORDER BY seq LIMIT ?"
  ).bind(cutoff(), MAX_EVENTS).all();
  return results.map(row => ({
    receivedAt: row.received_at,
    event: JSON.parse(row.payload),
  }));
}

async function enqueue(db, events) {
  const insert = db.prepare(
    "INSERT INTO pending_events (event_id, received_at, payload) VALUES (?, ?, ?) " +
    "ON CONFLICT(event_id) DO NOTHING"
  );
  const now = Date.now();
  const results = await db.batch(events.map(event =>
    insert.bind(event.webhookEventId, now, JSON.stringify(event))
  ));
  return events.filter((_, i) => results[i].meta.changes > 0);
}

async function notifyAgent(env) {
  try {
    const url = new URL(env.AGENT_WEBHOOK_URL);
    if (url.protocol !== "https:" || url.username || url.password) {
      console.error("Invalid Agent HTTPS endpoint");
      return;
    }
    const response = await fetch(url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.AGENT_WEBHOOK_TOKEN}`,
      },
      body: JSON.stringify({ type: "line.pending" }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) console.warn("Agent notification failed", response.status);
    await response.body?.cancel();
  } catch {
    // Never log the endpoint or credentials. Agent can recover via /pending.
    console.warn("Agent notification failed");
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function checkRelaySecret(req, env) {
  const provided = req.headers.get("x-relay-secret") || "";
  const expected = env.RELAY_SHARED_SECRET || "";
  if (!expected || provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ provided.charCodeAt(i);
  }
  return diff === 0;
}

export default {
  async scheduled(controller, env) {
    await env.DB.prepare("DELETE FROM pending_events WHERE received_at <= ?").bind(cutoff()).run();
  },

  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/health" && req.method === "GET") {
      return json({ ok: true });
    }

    if (path === "/count" && req.method === "GET") {
      const count = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM pending_events WHERE received_at > ?"
      ).bind(cutoff()).first("n");
      return json({ count });
    }

    if (path === "/webhook" && req.method === "POST") {
      if (!env.LINE_CHANNEL_SECRET) return json({ error: "missing channel secret" }, 503);
      const bodyText = await req.text();
      const signature = req.headers.get("x-line-signature");
      const valid = await verifySignature(env.LINE_CHANNEL_SECRET, bodyText, signature);
      if (!valid) return json({ error: "invalid signature" }, 401);

      let payload;
      try {
        payload = JSON.parse(bodyText);
      } catch {
        return json({ error: "invalid json" }, 400);
      }
      const events = payload?.events;
      if (!Array.isArray(events) || events.some(ev => !validId(ev?.webhookEventId))) {
        return json({ error: "invalid events" }, 400);
      }
      const messages = events.filter(accepted);
      const inserted = messages.length ? await enqueue(env.DB, messages) : [];
      if (inserted.length) {
        if (env.LINE_CHANNEL_ACCESS_TOKEN) {
          ctx.waitUntil(replyBatch(env, inserted));
        }
        if (env.AGENT_WEBHOOK_URL && env.AGENT_WEBHOOK_TOKEN) {
          ctx.waitUntil(notifyAgent(env));
        } else if (env.AGENT_WEBHOOK_URL || env.AGENT_WEBHOOK_TOKEN) {
          console.warn("Incomplete Agent webhook configuration");
        }
      }
      return json({ ok: true });
    }

    if (path === "/pending" && req.method === "GET") {
      if (!checkRelaySecret(req, env)) return json({ error: "unauthorized" }, 401);
      const pending = await readPending(env.DB);
      return json({ count: pending.length, items: pending });
    }

    if (path === "/ack" && req.method === "POST") {
      if (!checkRelaySecret(req, env)) return json({ error: "unauthorized" }, 401);
      let body;
      try {
        body = await req.json();
      } catch {
        return json({ error: "invalid json" }, 400);
      }
      if (!Array.isArray(body?.ids) || !body.ids.every(validId)) {
        return json({ error: "invalid ids" }, 400);
      }
      const [, count] = await env.DB.batch([
        env.DB.prepare(
          "DELETE FROM pending_events WHERE event_id IN (SELECT value FROM json_each(?))"
        ).bind(JSON.stringify(body.ids)),
        env.DB.prepare("SELECT COUNT(*) AS remaining FROM pending_events WHERE received_at > ?").bind(cutoff()),
      ]);
      return json({ ok: true, remaining: count.results[0].remaining });
    }

    return json({ error: "not found" }, 404);
  },
};
