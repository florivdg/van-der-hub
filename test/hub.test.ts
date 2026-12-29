import { evictDurableObject, reset } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, expect, test, vi } from 'vitest'

const AUTH = { Authorization: 'Bearer test-token' }
const DAY = 86_400

const request = (path: string, init?: RequestInit) => exports.default.fetch(`https://hub.test${path}`, init)
const post = (path: string, body: unknown, headers: HeadersInit = AUTH) =>
  request(path, { method: 'POST', headers, body: JSON.stringify(body) })
const getJson = async (path: string) => (await request(path)).json()

/// Open the live stream and return a function that reads its next chunk
const openLive = async (init?: RequestInit) => {
  const res = await request('/browser/live', init)
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  const next = async () => new TextDecoder().decode((await reader.read()).value)
  return { res, reader, next }
}

afterEach(async () => {
  vi.restoreAllMocks()
  await reset()
})

test('falls back to Safari while nothing is stored', async () => {
  expect(await getJson('/browser/get')).toEqual({ browser: 'com.apple.Safari' })
  expect(await getJson('/browser/history')).toEqual([])
})

test('stores the browser and survives an eviction', async () => {
  const res = await post('/browser/set', { browser: 'org.mozilla.firefox', machine: 'mini' })
  expect(await res.json()).toEqual([
    { id: 1, browserKey: 'org.mozilla.firefox', machineKey: 'mini', createdAt: expect.stringMatching(/^\d{4}-.*Z$/) },
  ])

  await evictDurableObject(env.HUB.get(env.HUB.idFromName('hub')))
  expect(await getJson('/browser/get')).toEqual({ browser: 'org.mozilla.firefox' })
})

test('protects all writing routes', async () => {
  for (const path of ['/browser/set', '/browser/import', '/noti/broadcast']) {
    expect((await post(path, {}, {})).status).toBe(401)
    expect((await post(path, {}, { Authorization: 'Bearer wrong' })).status).toBe(401)
  }
})

test('rejects invalid input', async () => {
  expect((await post('/browser/set', {})).status).toBe(400)
  expect((await post('/noti/broadcast', {})).status).toBe(400)
  expect((await request('/browser/history?limit=0')).status).toBe(400)
  expect((await request('/browser/stats?days=1.5')).status).toBe(400)
  expect((await request('/nope')).status).toBe(404)
  expect((await request('/browser/set')).status).toBe(404)
})

test('streams the current browser and every change to all live clients', async () => {
  const [a, b] = [await openLive({ headers: { Origin: 'https://flori.dev' } }), await openLive()]
  expect(a.res.headers.get('Content-Type')).toBe('text/event-stream')
  expect(a.res.headers.get('Access-Control-Allow-Origin')).toBe('https://flori.dev')
  expect(await a.next()).toBe('data: com.apple.Safari\n\n')
  expect(await b.next()).toBe('data: com.apple.Safari\n\n')

  // Setting the same browser again is stored, but not announced
  await post('/browser/set', { browser: 'com.apple.Safari' })
  await post('/browser/set', { browser: 'com.google.Chrome' })
  expect(await a.next()).toBe('data: com.google.Chrome\n\n')
  expect(await b.next()).toBe('data: com.google.Chrome\n\n')

  await Promise.all([a.reader.cancel(), b.reader.cancel()])
})

test('imports entries once and computes stats from them', async () => {
  const now = Math.floor(Date.now() / 1000)
  const today = new Date(now * 1000).toISOString().split('T')[0]
  const entries = [
    { id: 3, browserKey: 'safari', machineKey: 'mini', createdAt: now - 60 * DAY },
    { id: 7, browserKey: 'chrome', machineKey: 'mini', createdAt: now },
    { id: 9, browserKey: 'safari', machineKey: 'book', createdAt: now },
    { id: 10, browserKey: 'safari', machineKey: 'book', createdAt: now },
  ]
  expect(await (await post('/browser/import', entries)).json()).toEqual({ imported: 4 })
  expect((await post('/browser/import', entries)).status).toBe(409)

  expect(await getJson('/browser/get')).toEqual({ browser: 'safari' })
  expect(await getJson('/browser/stats')).toEqual({
    totalEntries: 3,
    days: 30,
    browserDistribution: { chrome: 1, safari: 2 },
    machineDistribution: { mini: 1, book: 2 },
    machineBrowserDistribution: { mini: { chrome: 1 }, book: { safari: 2 } },
    timeSeriesDistribution: { [today]: { chrome: 1, safari: 2 } },
  })
  expect(await getJson('/browser/stats?days=all')).toMatchObject({ totalEntries: 4, days: 'all' })

  // New entries continue after the imported ids and show up despite the stats cache
  expect(await (await post('/browser/set', { browser: 'arc' })).json()).toMatchObject([
    { id: 11, machineKey: 'unknown' },
  ])
  expect(await getJson('/browser/stats')).toMatchObject({ totalEntries: 4 })
})

test('leaves nothing behind when an import fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const valid = { id: 1, browserKey: 'safari', machineKey: 'mini', createdAt: 1 }
  expect((await post('/browser/import', [valid, { ...valid, id: 2, browserKey: null }])).status).toBe(500)
  expect(await getJson('/browser/history')).toEqual([])
})

test('caps the public history', async () => {
  const entries = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, browserKey: 'b', machineKey: 'm', createdAt: i }))
  await post('/browser/import', entries)
  expect(await getJson('/browser/history')).toHaveLength(10)
  expect(await getJson('/browser/history?limit=1000')).toHaveLength(100)
})

test('broadcasts messages via Telegram', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
  expect(await (await post('/noti/broadcast', { message: 'hi' })).json()).toEqual({ sent: true })
  const [url, init] = fetchMock.mock.calls[0]
  expect(url).toBe('https://api.telegram.org/bottest-bot/sendMessage')
  expect(JSON.parse(init?.body as string)).toEqual({ chat_id: 'test-chat', text: 'hi' })
})
