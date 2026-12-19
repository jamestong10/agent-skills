import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { readFileSync, realpathSync } from 'node:fs'

export async function run(command, id, input, env = process.env, request = fetch) {
  const required = name => {
    if (!env[name]?.trim()) throw new Error('Missing ' + name)
    return env[name]
  }
  const base = new URL(required('LINE_RELAY_URL'))
  if (base.protocol !== 'https:' || base.href !== base.origin + '/') {
    throw new Error('Expected HTTPS relay origin')
  }
  const options = () => ({ redirect: 'error', signal: AbortSignal.timeout(15000) })
  async function relay(path, body) {
    const headers = {}
    if (['pending', 'ack'].includes(path)) headers['x-relay-secret'] = required('RELAY_SHARED_SECRET')
    if (body) headers['content-type'] = 'application/json'
    const response = await request(base.origin + '/' + path, {
      ...options(), headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body)
    })
    if (!response.ok) throw new Error('Relay ' + path + ' HTTP ' + response.status)
    return response.json()
  }
  if (['health', 'count'].includes(command)) return relay(command)
  if (command === 'pending') {
    const { items } = await relay('pending')
    return items.map(({ receivedAt, event }) => ({
      receivedAt, id: event.webhookEventId, source: event.source,
      type: event.message?.type, text: event.message?.text
    }))
  }
  if (!['ack', 'push'].includes(command) || !id?.trim()) {
    throw new Error('Usage: health | count | pending | push EVENT_ID < text | ack EVENT_ID')
  }
  if (command === 'ack') return relay('ack', { ids: [id] })
  const text = input.trim()
  if (!text || text.length > 5000) throw new Error('Expected 1–5000 characters on stdin')
  const { items } = await relay('pending')
  const source = items.find(i => i.event.webhookEventId === id)?.event.source
  const field = new Map([['user','userId'], ['group','groupId'], ['room','roomId']]).get(source?.type)
  const to = field && source[field]
  if (!to) throw new Error('Event unavailable or missing destination')

  // One logical push per event. Reuse the key if acknowledgement failed.
  const bytes = createHash('sha256').update(base.origin + '/' + id).digest()
  bytes[6] = (bytes[6] & 15) | 0x40
  bytes[8] = (bytes[8] & 63) | 0x80
  const key = bytes.toString('hex').slice(0,32).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5')
  const response = await request('https://api.line.me/v2/bot/message/push', {
    ...options(), method: 'POST',
    headers: {
      authorization: 'Bearer ' + required('LINE_CHANNEL_ACCESS_TOKEN'),
      'content-type': 'application/json', 'x-line-retry-key': key
    },
    body: JSON.stringify({ to, messages: [{ type: 'text', text }] })
  })
  if (response.status === 409 && response.headers.get('x-line-accepted-request-id')) {
    return { previouslyAccepted: true }
  }
  if (!response.ok) throw new Error('LINE push HTTP ' + response.status)
  return { accepted: true }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [, , command, id] = process.argv
  try {
    console.log(JSON.stringify(await run(command, id, command === 'push' ? readFileSync(0,'utf8') : '')))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
