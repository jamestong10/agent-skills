# Setup and operations

Use a LINE official account with Messaging API enabled, Node.js 24, and a Cloudflare account with Workers and D1. Keep the deployment outside the installed skill so upgrades preserve settings. Run remote changes only for the operator's intended account and target.

## New deployment

From the installed skill directory, choose a new private working directory and a unique name in place of my-line-bridge.

```sh
mkdir "$HOME/my-line-bridge-work" || exit 1
cp -R assets/worker/. "$HOME/my-line-bridge-work"/
cd "$HOME/my-line-bridge-work"
printf 'node_modules/\n.wrangler/\n.dev.vars*\n.env*\n' > .gitignore
npm ci
npm test
npx wrangler login
npx wrangler whoami
npx wrangler d1 create my-line-bridge
cp wrangler.toml.template wrangler.toml
```

Replace both REPLACE_NAME entries with the chosen name and REPLACE_D1_ID with the returned UUID. Keep binding DB. For existing infrastructure, compare the deployed configuration and migrations first. Preserve database IDs, routes, schedules, other bindings and secret names. A KV queue needs a separate migration. Never deploy a stock template over a customized relay.

```sh
npx wrangler d1 migrations apply DB --remote
npx wrangler deploy --keep-vars
npx wrangler secret put LINE_CHANNEL_SECRET
npx wrangler secret put RELAY_SHARED_SECRET
```

Enter values at the prompts. Use the LINE channel secret and a distinct random relay secret (32 bytes or more). Store the relay secret in a credential manager for the client. Never commit tokens or paste them into agent conversations.

## Optional behavior

- To enable immediate confirmation, run `npx wrangler secret put LINE_CHANNEL_ACCESS_TOKEN`. It uses the reply token for every accepted message with a reply token, before any client audience checks. Leave unset for no automatic reply. For dynamic text and an on/off switch see the optional KV configuration below.
- Configure both AGENT_WEBHOOK_URL and AGENT_WEBHOOK_TOKEN with Wrangler secret put to notify an HTTPS listener. Validate the bearer token there. The body is `{"type":"line.pending"}`. Have the listener trigger one queue consumer. Otherwise poll from an external scheduler. Installation does not start a listener or scheduler.
- Direct messages and explicit bot mentions in groups or rooms are accepted. The public /count endpoint exposes backlog size. Data expires after 24 hours and a minute cron deletes expired rows. To change retention adjust RETENTION_HOURS and the expiry tests, then retest and redeploy.

## Connect and verify

Inject LINE_RELAY_URL (HTTPS origin without a path), RELAY_SHARED_SECRET and, for push only, LINE_CHANNEL_ACCESS_TOKEN into the agent process through its secret manager. Keep LINE_CHANNEL_SECRET on the Worker. Run health and count from SKILL.md. Configure the LINE webhook at the deployed origin plus /webhook, verify and enable it. Disable overlapping automatic responses. Test with an authorized account, including a group message without a mention. Verify pending, then explicitly authorize any live push and ACK.

If health succeeds but count fails, check DB and migrations. A pending 401 indicates a relay secret mismatch. For webhook 401 check the channel secret. For missing confirmations check Worker access token and LINE response status without logging payloads. For updates, run npm test and compare configuration before deploying with --keep-vars. Record the deployed version.

[LINE webhook setup](https://developers.line.biz/en/docs/messaging-api/receiving-messages/) · [Push retries](https://developers.line.biz/en/docs/messaging-api/retrying-api-request/) · [Cloudflare D1](https://developers.cloudflare.com/d1/)

## Optional KV configuration for automatic replies

Keep the queue, deduplication, counts and ACKs in D1. Store only non-sensitive reply settings in a dedicated KV namespace. Keep the access token in Worker secrets. Skip this section to use the built-in text.

From the deployment directory, create a namespace or reuse a dedicated one. Replace REPLACE_KV_ID with the returned ID. For a new namespace, initialize the key before deploying. Check existing settings before overwriting them.

```sh
npx wrangler kv namespace create my-line-reply-config --update-config=false
npx wrangler kv key put auto_reply '{"enabled":true,"text":"Message received."}' --namespace-id REPLACE_KV_ID --remote
```

Append the binding to wrangler.toml once and deploy after reviewing the target.

```toml
[[kv_namespaces]]
binding = "CONFIG"
id = "REPLACE_KV_ID"
```

After deployment, update auto_reply via the dashboard or Wrangler without redeploying. Use `{"enabled":false}` to pause. When enabled, provide nonblank text up to 5000 UTF-16 code units. With CONFIG bound, missing, unreadable or malformed settings skip the confirmation. D1 processing and agent notifications continue. KV updates may take 60 seconds or more to propagate. Do not use this setting for access control.
