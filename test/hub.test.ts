import { evictDurableObject, reset, runInDurableObject } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { afterEach, expect, test, vi } from 'vitest'

const AUTH = { Authorization: 'Bearer test-token' }
const DAY = 86_400

const request = (path: string, init?: RequestInit) => exports.default.fetch(`https://hub.test${path}`, init)
const post = (path: string, body: unknown, headers: HeadersInit = AUTH) =>
  request(path, { method: 'POST', headers, body: JSON.stringify(body) })
const getJson = async (path: string) => (await request(path)).json()
const getHub = () => env.HUB.get(env.HUB.idFromName('hub'))
const nowInSeconds = () => Math.floor(Date.now() / 1000)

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

  await evictDurableObject(getHub())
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

test('rejects invalid imports and still accepts a corrected one', async () => {
  const valid = { id: 1, browserKey: 'safari', machineKey: 'mini', createdAt: 1 }
  const invalid = [
    { id: 0 },
    { id: 1.5 },
    { id: 1 }, // duplicate
    { browserKey: '' },
    { browserKey: null },
    { browserKey: 'a\n\ndata: b' },
    { machineKey: 'x'.repeat(201) },
    { createdAt: 'not-a-date' },
    { createdAt: Date.now() }, // milliseconds
  ]
  for (const change of invalid) {
    expect((await post('/browser/import', [valid, { ...valid, id: 2, ...change }])).status).toBe(400)
  }
  expect((await post('/browser/import', [null])).status).toBe(400)
  expect((await post('/browser/import', {})).status).toBe(400)
  expect((await request('/browser/import', { method: 'POST', headers: AUTH, body: '[' })).status).toBe(400)

  expect(await getJson('/browser/history')).toEqual([])
  expect((await post('/browser/import', [valid])).status).toBe(200)
})

test('keeps the largest allowed import within the daily write limit', async () => {
  const entries = Array.from({ length: 40_001 }, (_, i) => ({
    id: i + 1,
    browserKey: 'b',
    machineKey: 'm',
    createdAt: i * 600,
  }))
  expect((await post('/browser/import', entries)).status).toBe(400)

  const written = await runInDurableObject(getHub(), async (hub, { storage }) => {
    const exec = vi.spyOn(storage.sql, 'exec')
    expect(hub.importEntries(JSON.stringify(entries.slice(1)))).toEqual({ imported: 40_000 })
    return exec.mock.results.reduce((sum, { value }) => sum + value.rowsWritten, 0)
  })
  expect(written).toBeGreaterThan(0)
  expect(written).toBeLessThanOrEqual(80_000)
})

test('reads few rows regardless of the size of the history', async () => {
  const now = nowInSeconds()
  const entries = Array.from({ length: 5000 }, (_, i) => ({
    id: i + 1,
    browserKey: `b${i % 3}`,
    machineKey: 'm',
    createdAt: now - (5000 - i) * 3600,
  }))
  await post('/browser/import', entries)

  await runInDurableObject(getHub(), async (hub, { storage }) => {
    const exec = vi.spyOn(storage.sql, 'exec')
    const readRows = () => exec.mock.results.reduce((sum, { value }) => sum + value.rowsRead, 0)

    // Compare with counting all entries, for ranges that start in the middle of a day
    for (const days of [1, 7, 30, 100, 10_000, 1e15, 'all'] as const) {
      const threshold = days === 'all' ? 0 : nowInSeconds() - days * DAY
      const covered = entries.filter(({ createdAt }) => createdAt > threshold)
      const expected: Record<string, number> = {}
      for (const { browserKey } of covered) expected[browserKey] = (expected[browserKey] ?? 0) + 1

      exec.mockClear()
      const stats = hub.getStats(days)
      expect(stats.totalEntries).toBe(covered.length)
      expect({ ...stats.browserDistribution }).toEqual(expected)
      const dates = Object.keys(stats.timeSeriesDistribution)
      expect(dates).toEqual(dates.toSorted().reverse())
      // There are 24 entries per day, only those of the first day may be read
      expect(readRows()).toBeLessThanOrEqual(24 * 4)
    }

    exec.mockClear()
    expect(hub.getHistory(100)).toHaveLength(100)
    expect(readRows()).toBe(0)
  })
})

test('keeps totals and history across an eviction', async () => {
  await post('/browser/set', { browser: 'safari', machine: 'mini' })
  await post('/browser/set', { browser: 'chrome', machine: 'mini' })
  const [stats, history] = [await getJson('/browser/stats'), await getJson('/browser/history')]
  expect(stats).toMatchObject({ totalEntries: 2 })

  await evictDurableObject(getHub())
  expect(await getJson('/browser/stats')).toEqual(stats)
  expect(await getJson('/browser/history')).toEqual(history)
})

test('counts names that are also object properties', async () => {
  for (const machine of ['constructor', '__proto__', '__proto__']) {
    expect((await post('/browser/set', { browser: 'toString', machine })).status).toBe(200)
  }
  const text = await (await request('/browser/stats')).text()
  expect(text).toContain('"machineDistribution":{"__proto__":2,"constructor":1}')
  expect(text).toContain('"browserDistribution":{"toString":3}')
  expect(({} as Record<string, unknown>).toString).toBe(Object.prototype.toString)
})

test('rejects keys that would break the live stream', async () => {
  for (const key of ['a\n\ndata: b', 'a\rb', 'x'.repeat(201)]) {
    expect((await post('/browser/set', { browser: key })).status).toBe(400)
    expect((await post('/browser/set', { browser: 'safari', machine: key })).status).toBe(400)
  }
  expect(await getJson('/browser/history')).toEqual([])
})

test('stops the heartbeat with the last live client', async () => {
  // biome-ignore lint/complexity/useLiteralKeys: the bracket notation allows access to the private property
  const hasHeartbeat = () => runInDurableObject(getHub(), async (hub) => hub['heartbeat'] !== null)
  const [a, b] = [await openLive(), await openLive()]
  await Promise.all([a.next(), b.next()])

  await a.reader.cancel()
  expect(await hasHeartbeat()).toBe(true)
  await b.reader.cancel()
  await vi.waitFor(async () => expect(await hasHeartbeat()).toBe(false))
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

test('reports messages Telegram did not accept', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 400 }))
  expect(await (await post('/noti/broadcast', { message: 'hi' })).json()).toEqual({ sent: false })
})
