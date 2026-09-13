import { readJson } from './http.ts'
import { query } from './turso.ts'

/// The browser used when no entry has been stored yet
const DEFAULT_BROWSER = 'com.apple.Safari'

/// How often a comment is sent to live clients, so proxies keep the connections open and disconnected clients get dropped (in seconds)
const HEARTBEAT_SECONDS = 25

/// A browser entry as stored in the browsers table
type BrowserEntry = {
  id: number
  browserKey: string
  machineKey: string
  /// Unix timestamp in seconds
  createdAt: number
}

/// The current default browser and the id of its entry, initialized from the most recent entry
let { id: currentId, browserKey: current } = await loadLatestBrowser()

/// Streams of all connected live clients
const liveClients = new Set<ReadableStreamDefaultController<string>>()

/**
 * Send a chunk to all live clients, dropping the ones that disconnected
 * @param chunk The server-sent events chunk
 */
const broadcast = (chunk: string) => {
  for (const client of liveClients) {
    try {
      client.enqueue(chunk)
    } catch {
      liveClients.delete(client)
    }
  }
}

// Send a heartbeat comment to all live clients
setInterval(() => broadcast(': ping\n\n'), HEARTBEAT_SECONDS * 1000)

/**
 * End all live streams, so their connections can close on shutdown
 */
export const closeLiveClients = () => {
  for (const client of liveClients) {
    try {
      client.close()
    } catch {
      // The client already disconnected
    }
  }
  liveClients.clear()
}

/**
 * Load the most recently stored browser from Turso
 * @returns The id and bundle identifier of the latest entry, id 0 if none has been stored yet
 */
async function loadLatestBrowser(): Promise<Pick<BrowserEntry, 'id' | 'browserKey'>> {
  const [latest] = await query<Pick<BrowserEntry, 'id' | 'browserKey'>>(
    'SELECT id, browserKey FROM browsers ORDER BY id DESC LIMIT 1',
  )
  return latest ?? { id: 0, browserKey: DEFAULT_BROWSER }
}

/**
 * Update the current browser and notify all live clients if it changed
 * @param entry The newly stored entry, ignored if a newer one was stored concurrently
 */
const setCurrentBrowser = ({ id, browserKey }: Pick<BrowserEntry, 'id' | 'browserKey'>) => {
  if (id <= currentId) return
  currentId = id
  if (browserKey === current) return
  current = browserKey
  broadcast(`data: ${browserKey}\n\n`)
  console.log(`Updated default browser to ${browserKey}`)
}

/**
 * Sync the current browser with the most recently stored entry
 */
const syncWithLatestEntry = async () => setCurrentBrowser(await loadLatestBrowser())

/**
 * Serialize an entry for API responses, with createdAt as ISO string
 * @param entry The entry as stored in Turso
 */
const toResponseEntry = (entry: BrowserEntry) => ({
  ...entry,
  createdAt: new Date(entry.createdAt * 1000).toISOString(),
})

/**
 * Increment the count of a key in a distribution
 * @param distribution The counts keyed by name
 * @param key The key to count
 */
const increment = (distribution: Record<string, number>, key: string) => {
  distribution[key] = (distribution[key] || 0) + 1
}

/**
 * Handle the GET /browser/get request
 */
export const handleGetBrowser = () => Response.json({ browser: current })

/**
 * Handle the GET /browser/history request
 * @param req The incoming request
 */
export const handleGetBrowserHistory = async (req: Request) => {
  const limit = Number(new URL(req.url).searchParams.get('limit') || 10)
  if (!Number.isSafeInteger(limit) || limit < 1) {
    return Response.json({ error: 'Invalid limit parameter: must be an integer >= 1' }, { status: 400 })
  }

  const entries = await query<BrowserEntry>(
    'SELECT id, browserKey, machineKey, createdAt FROM browsers ORDER BY id DESC LIMIT ?',
    [limit],
  )
  return Response.json(entries.map(toResponseEntry))
}

/**
 * Handle the GET /browser/stats request
 * @param req The incoming request
 */
export const handleGetBrowserStats = async (req: Request) => {
  // Get and validate the days query parameter, defaulting to 30
  const daysParam = new URL(req.url).searchParams.get('days') || '30'
  const days = daysParam === 'all' ? 'all' : Number(daysParam)
  if (days !== 'all' && (!Number.isSafeInteger(days) || days < 1)) {
    return Response.json({ error: 'Invalid days parameter: must be "all" or an integer >= 1' }, { status: 400 })
  }
  const threshold = days === 'all' ? 0 : Math.floor(Date.now() / 1000) - days * 86400

  // Execute the query
  const entries = await query<Omit<BrowserEntry, 'id'>>(
    'SELECT browserKey, machineKey, createdAt FROM browsers WHERE createdAt > ? ORDER BY createdAt DESC',
    [threshold],
  )

  // Count browsers overall, per machine, per machine and browser, and per day and browser
  const browserDistribution: Record<string, number> = {}
  const machineDistribution: Record<string, number> = {}
  const machineBrowserDistribution: Record<string, Record<string, number>> = {}
  const timeSeriesDistribution: Record<string, Record<string, number>> = {}
  for (const { browserKey, machineKey, createdAt } of entries) {
    const day = new Date(createdAt * 1000).toISOString().split('T')[0]
    machineBrowserDistribution[machineKey] ??= {}
    timeSeriesDistribution[day] ??= {}

    increment(browserDistribution, browserKey)
    increment(machineDistribution, machineKey)
    increment(machineBrowserDistribution[machineKey], browserKey)
    increment(timeSeriesDistribution[day], browserKey)
  }

  // Return all the stats as JSON.
  return Response.json({
    totalEntries: entries.length,
    days,
    browserDistribution,
    machineDistribution,
    machineBrowserDistribution,
    timeSeriesDistribution,
  })
}

/**
 * Handle the POST /browser/set request
 * @param req The incoming request
 */
export const handleSetBrowser = async (req: Request) => {
  const { browser, machine } = await readJson(req)
  if (!browser || typeof browser !== 'string') {
    return new Response('Missing browser value', { status: 400 })
  }

  // Persist first, so the in-memory value never gets ahead of the database
  const entries = await query<BrowserEntry>(
    'INSERT INTO browsers (browserKey, machineKey) VALUES (?, ?) RETURNING id, browserKey, machineKey, createdAt',
    [browser, typeof machine === 'string' ? machine : 'unknown'],
  ).catch(async (error) => {
    // The insert may have been committed although its response got lost, so sync with what is stored before failing
    await syncWithLatestEntry().catch(console.error)
    throw error
  })
  setCurrentBrowser(entries[0])

  return Response.json(entries.map(toResponseEntry))
}

/**
 * Handle the GET /browser/live request that sends events when the default browser changes
 * @param req The incoming request
 */
export const handleLiveBrowser = (req: Request) => {
  const body = new ReadableStream<string>({
    start(client) {
      client.enqueue(`data: ${current}\n\n`)
      liveClients.add(client)
      req.signal.addEventListener('abort', () => liveClients.delete(client))
    },
  })

  return new Response(body, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  })
}
