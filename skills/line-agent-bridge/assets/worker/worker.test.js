import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { Miniflare } from "miniflare";
import { readFileSync } from "node:fs";
import worker from "./worker.js";

const direct = { type: "message", source: { type: "user" } };

async function setup(t) {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response(); } }",
    d1Databases: ["DB"],
  });
  t.after(() => mf.dispose());
  const DB = await mf.getD1Database("DB");
  await DB.prepare(readFileSync(new URL("./migrations/0001_pending.sql", import.meta.url), "utf8")).run();
  const size = () => DB.prepare("SELECT COUNT(*) AS n FROM pending_events").first("n");
  const env = {
    DB,
    LINE_CHANNEL_SECRET: "channel",
    RELAY_SHARED_SECRET: "relay",
  };
  function call(path, body, headers = { "x-relay-secret": "relay" }) {
    return worker.fetch(new Request("https://example.org" + path, {
      method: body === undefined ? "GET" : "POST", body, headers,
    }), env);
  }
  function send(events) {
    const body = JSON.stringify({ events });
    return call("/webhook", body, {
      "x-line-signature": createHmac("sha256", "channel").update(body).digest("base64"),
    });
  }
  return { call, send, size, env };
}

test("health and LINE verification", async t => {
  const { call, send, size } = await setup(t);
  assert.deepEqual(await (await call("/health")).json(), { ok: true });
  assert.equal((await send([])).status, 200);
  assert.equal(await size(), 0);
});

test("reject unauthorized calls and missing channel secret", async t => {
  const { call, send, env, size } = await setup(t);
  assert.equal((await call("/webhook", "{}", {})).status, 401);
  assert.equal((await call("/pending", undefined, {})).status, 401);
  assert.equal((await call("/ack", "{}", { "x-relay-secret": "wrong" })).status, 401);
  delete env.LINE_CHANNEL_SECRET;
  assert.equal((await send([])).status, 503);
  assert.equal(await size(), 0);
});

test("deduplicate pending IDs and acknowledge only selected events", async t => {
  const { call, send } = await setup(t);
  const a = { ...direct, webhookEventId: "a", message: { text: "你好" } };
  const b = { ...direct, webhookEventId: "b" };
  assert.equal((await send([a, a])).status, 200);
  assert.equal((await send([a, b])).status, 200);
  const pending = await (await call("/pending")).json();
  assert.equal(pending.count, 2);
  assert.deepEqual(pending.items.map(item => item.event), [a, b]);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await (await call("/ack", '{"ids":["a"]}')).json(), { ok: true, remaining: 1 });
  }
  assert.deepEqual((await (await call("/pending")).json()).items[0].event, b);
});

test("reject malformed input without writing", async t => {
  const { call, send, size } = await setup(t);
  for (const body of ["{", "null", "{}", '{"ids":[null]}']) {
    assert.equal((await call("/ack", body)).status, 400);
  }
  assert.equal((await send([{}])).status, 400);
  assert.equal(await size(), 0);
});

test("page through a backlog without dropping older events", async t => {
  const { call, send } = await setup(t);
  await send(Array.from({ length: 101 }, (_, i) => ({ ...direct, webhookEventId: String(i) })));
  const { count, items } = await (await call("/pending")).json();
  assert.equal(count, 100);
  assert.equal(items[0].event.webhookEventId, "0");
  const ids = items.map(item => item.event.webhookEventId);
  const ack = await call("/ack", JSON.stringify({ ids }));
  assert.equal((await ack.json()).remaining, 1);
  assert.equal((await (await call("/pending")).json()).items[0].event.webhookEventId, "100");
});

test("concurrent webhooks and ack preserve unrelated events", async t => {
  const { call, send } = await setup(t);
  await send([{ ...direct, webhookEventId: "old" }]);
  const ids = Array.from({ length: 12 }, (_, i) => String(i));
  const replies = await Promise.all([
    ...ids.map(webhookEventId => send([{ ...direct, webhookEventId }, { ...direct, webhookEventId: "shared" }])),
    call("/ack", '{"ids":["old"]}'),
  ]);
  assert.ok(replies.every(response => response.ok));
  const { items } = await (await call("/pending")).json();
  assert.deepEqual(items.map(item => item.event.webhookEventId).sort(), [...ids, "shared"].sort());
});

async function setupWebhook(t, outboundService, url = "https://agent.example.org/hooks/line", token = "", useKV = false) {
  const mf = new Miniflare({
    modules: true,
    scriptPath: "harness.mjs",
    modulesRules: [{ type: "ESModule", include: ["**/*.js"] }],
    // Await background work in the test harness before checking outbound requests.
    script: `
      import worker from "./worker.js";
      export default {
        async fetch(request, env) {
          const tasks = [];
          const response = await worker.fetch(request, env, {
            waitUntil: task => tasks.push(task),
          });
          await Promise.all(tasks);
          return response;
        }
      };
    `,
    compatibilityDate: "2025-09-01",
    d1Databases: ["DB"],
    kvNamespaces: useKV ? ["CONFIG"] : [],
    bindings: {
      LINE_CHANNEL_SECRET: "channel",
      RELAY_SHARED_SECRET: "relay",
      LINE_CHANNEL_ACCESS_TOKEN: token,
      AGENT_WEBHOOK_URL: url,
      AGENT_WEBHOOK_TOKEN: "notify-only",
    },
    outboundService,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await db.prepare(readFileSync("migrations/0001_pending.sql", "utf8")).run();
  const pending = async () => (await mf.dispatchFetch("https://relay.example.org/pending", {
    headers: { "x-relay-secret": "relay" },
  })).json();
  async function submit(events, valid = true) {
    const body = JSON.stringify({ events });
    const signature = createHmac("sha256", "channel").update(body).digest("base64");
    const res = await mf.dispatchFetch("https://relay.example.org/webhook", {
      method: "POST", body, headers: { "x-line-signature": valid ? signature : "invalid" },
    });
    assert.equal(res.status, valid ? 200 : 401);
    await res.text();
  }
  return { pending, submit, config: useKV ? await mf.getKVNamespace("CONFIG") : null };
}

test("notify once after commit with a separate credential and no LINE content", async t => {
  const requests = [];
  const { pending, submit } = await setupWebhook(t, async req => {
    requests.push({
      url: req.url, method: req.method, auth: req.headers.get("authorization"),
      body: await req.json(), count: (await pending()).count,
    });
    return new Response(null, { status: 204 });
  });
  const events = [{ ...direct, webhookEventId: "one", message: { text: "private" } }, { ...direct, webhookEventId: "two" }];
  await submit([], true);
  await submit(events, false);
  await submit(events);
  await submit(events);
  assert.deepEqual(requests, [{
    url: "https://agent.example.org/hooks/line", method: "POST", auth: "Bearer notify-only",
    body: { type: "line.pending" }, count: 2,
  }]);
  assert.equal((await pending()).count, 2);
});

test("failed Agent delivery leaves the event available for polling", async t => {
  let calls = 0;
  const { pending, submit } = await setupWebhook(t, () => {
    calls++;
    return new Response(null, { status: 503 });
  });
  await submit([{ ...direct, webhookEventId: "retry" }]);
  assert.equal(calls, 1);
  assert.equal((await pending()).items[0].event.webhookEventId, "retry");
});

test("refuse plaintext notification destinations", async t => {
  let calls = 0;
  const { pending, submit } = await setupWebhook(t, () => {
    calls++;
    return new Response();
  }, "http://agent.example.org/");
  await submit([{ ...direct, webhookEventId: "safe" }]);
  assert.equal(calls, 0);
  assert.equal((await pending()).count, 1);
});

test("never forward the notification token through a redirect", async t => {
  const urls = [];
  const { submit } = await setupWebhook(t, req => {
    urls.push(req.url);
    return Response.redirect("https://other.example.org/", 307);
  });
  await submit([{ ...direct, webhookEventId: "redirect" }]);
  assert.deepEqual(urls, ["https://agent.example.org/hooks/line"]);
});

test("only direct messages and self mentions are stored and replied to once", async t => {
  const replies = [];
  const { submit, pending } = await setupWebhook(t, async req => {
    if (req.url === "https://api.line.me/v2/bot/message/reply") {
      replies.push([req.headers.get("authorization"), await req.json()]);
    }
    return new Response(null, { status: 503 });
  }, undefined, "line-token");
  const events = ["user", "group", "room", "group", "room", "user"].map((type, i) => ({
    type: i === 5 ? "follow" : "message", source: { type },
    webhookEventId: String(i), replyToken: String(i),
    message: i === 3 ? {} : { mention: { mentionees: [{ isSelf: i < 3 }] } },
  }));
  await submit(events, false);
  await submit(events);
  await submit(events);
  assert.deepEqual((await pending()).items.map(x => x.event), events.slice(0, 3));
  assert.deepEqual(replies.sort((a,b) => a[1].replyToken - b[1].replyToken),
    ["0","1","2"].map(replyToken => ["Bearer line-token", {
      replyToken, messages: [{ type: "text", text: "收到，我先記下來，處理好再回你" }],
    }]));
});

test("expired messages disappear before scheduled cleanup even without further traffic", async t => {
  const { env, send, call, size } = await setup(t);
  await send(["old", "recent"].map(webhookEventId => ({ ...direct, webhookEventId })));
  await env.DB.prepare("UPDATE pending_events SET received_at = ? WHERE event_id = 'old'")
    .bind(Date.now() - 86400000).run();
  assert.deepEqual(await (await call("/count", undefined, {})).json(), { count: 1 });
  assert.deepEqual((await (await call("/pending")).json()).items.map(x => x.event.webhookEventId), ["recent"]);
  assert.equal((await (await call("/ack", '{"ids":[]}')).json()).remaining, 1);
  assert.equal(await size(), 2);
  await worker.scheduled({}, env);
  assert.equal(await size(), 1);
});

test("KV controls confirmations independently of D1 and notifications", async t => {
  const replies = [];
  let notifications = 0;
  const { pending, submit, config } = await setupWebhook(t, async req => {
    if (req.url === "https://api.line.me/v2/bot/message/reply") {
      const body = await req.json();
      replies.push([body.replyToken, body.messages[0].text]);
    } else {
      notifications++;
    }
    return new Response(null, { status: 204 });
  }, undefined, "line-token", true);
  const message = id => ({ ...direct, webhookEventId: id, replyToken: id });
  await submit([message("missing")]);
  await config.put("auto_reply", JSON.stringify({ enabled: true, text: "已收到" }));
  await submit([message("a"), message("b"), message("a")]);
  await config.put("auto_reply", JSON.stringify({ enabled: false }));
  await submit([message("off")]);
  await config.put("auto_reply", "{");
  await submit([message("broken")]);
  await config.put("auto_reply", JSON.stringify({ enabled: true, text: " " }));
  await submit([message("blank")]);
  assert.deepEqual(replies.sort(), [["a", "已收到"], ["b", "已收到"]]);
  assert.equal(notifications, 5);
  assert.equal((await pending()).count, 6);
});
