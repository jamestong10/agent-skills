import { test } from 'node:test'
import assert from 'node:assert/strict'
import { run } from '../skills/line-agent-bridge/scripts/bridge.mjs'

const env = { LINE_RELAY_URL: 'https://relay.example.org', RELAY_SHARED_SECRET: 'local', LINE_CHANNEL_ACCESS_TOKEN: 'fake' }
const event = { webhookEventId: 'abc', source: { type: 'group', groupId: 'group', userId: 'author' }, replyToken: 'hidden' }
const pending = () => Response.json({ items: [{ event }] })

test('read hides reply token and ACK is explicit', async () => {
  const result = await run('pending', null, '', env, pending)
  assert.equal(result[0].id, 'abc')
  assert.ok(!JSON.stringify(result).includes('hidden'))
  await run('ack', 'abc', '', env, (url, opts) => {
    assert.equal(url, env.LINE_RELAY_URL + '/ack')
    assert.deepEqual(JSON.parse(opts.body), { ids: ['abc'] })
    return Response.json({ remaining: 0 })
  })
})

test('push targets the conversation, isolates credentials and reuses the same retry key', async () => {
  const keys = []
  const mock = (url, opts) => {
    assert.equal(opts.redirect, 'error')
    if (url === env.LINE_RELAY_URL + '/pending') {
      assert.equal(opts.headers.authorization, undefined)
      return pending()
    }
    assert.equal(url, 'https://api.line.me/v2/bot/message/push')
    assert.equal(opts.headers['x-relay-secret'], undefined)
    assert.equal(JSON.parse(opts.body).to, 'group')
    keys.push(opts.headers['x-line-retry-key'])
    return new Response(null, {status: 503})
  }
  for (let i = 0; i < 2; i++) await assert.rejects(run('push','abc','hello',env,mock), /503/)
  assert.equal(keys.length, 2)
  assert.ok(keys[0] && keys[0] === keys[1])
  await assert.rejects(run('push','unknown','hello',env,mock), /unavailable/)
})
