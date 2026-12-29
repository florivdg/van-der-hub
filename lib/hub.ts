import { DurableObject } from 'cloudflare:workers'
import { type BrowserEntry, parseEntries } from './entry.ts'

/// The browser used when no entry has been stored yet
const DEFAULT_BROWSER = 'com.apple.Safari'

/// The maximum number of entries the history returns
const MAX_HISTORY = 100

/// How often a comment is sent to live clients, so proxies keep the connections open (in ms)
const HEARTBEAT_INTERVAL = 25_000

/// How many entries a chunk holds. Even with the longest keys a chunk stays far below the 8 MB limit per record.
const CHUNK_SIZE = 1000

/// The prefix of the storage keys of all chunks
const CHUNK_PREFIX = 'entries:'

/**
 * Get the storage key of a chunk, padded so the keys sort in the order of the chunks
 * @param index The index of the chunk
 */
const getChunkKey = (index: number) => `${CHUNK_PREFIX}${String(index).padStart(6, '0')}`

/// Counts keyed by name
type Distribution = Record<string, number>

/// The browser usage within a time range
export type BrowserStats = {
  totalEntries: number
  browserDistribution: Distribution
  machineDistribution: Distribution
  machineBrowserDistribution: Record<string, Distribution>
  timeSeriesDistribution: Record<string, Distribution>
}

/**
 * Create a dictionary without a prototype, so names like "constructor" or "__proto__" are ordinary keys
 */
const createDictionary = <T>(): Record<string, T> => Object.create(null)

/**
 * Increment the count of a key in a distribution
 * @param distribution The counts keyed by name
 * @param key The key to count
 */
const increment = (distribution: Distribution, key: string) => {
  distribution[key] = (distribution[key] ?? 0) + 1
}

const encoder = new TextEncoder()

/**
 * The single instance that owns the current browser, its history and all live streams.
 * It is only billed while handling requests or while at least one live client is connected.
 *
 * Entries are stored twice: as rows of the browsers table, and in chunks that load the whole history with one row read
 * per 1,000 entries on wake-up. The public routes are answered from memory only, so no amount of requests can use up the
 * daily row reads, which would take down the instance.
 */
export class Hub extends DurableObject<Env> {
  /// All entries, sorted by id
  private entries: BrowserEntry[]

  /// Streams of all connected live clients
  private liveClients = new Set<ReadableStreamDefaultController<Uint8Array>>()

  /// Only set while live clients are connected, since a running timer keeps the instance awake
  private heartbeat: ReturnType<typeof setInterval> | null = null

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS browsers (
        id INTEGER PRIMARY KEY NOT NULL,
        browserKey TEXT NOT NULL,
        machineKey TEXT NOT NULL,
        createdAt INTEGER DEFAULT (unixepoch()) NOT NULL
      )
    `)
    this.entries = [...ctx.storage.kv.list<BrowserEntry[]>({ prefix: CHUNK_PREFIX })].flatMap(([, chunk]) => chunk)
  }

  /**
   * Get the current default browser, which is the one of the most recent entry
   */
  getBrowser() {
    return this.entries.at(-1)?.browserKey ?? DEFAULT_BROWSER
  }

  /**
   * Store a new entry and notify all live clients if the browser changed
   * @param browserKey The bundle identifier of the browser
   * @param machineKey The machine the browser was set on
   */
  setBrowser(browserKey: string, machineKey: string) {
    const [entry] = this.store(() => [
      this.ctx.storage.sql
        .exec<BrowserEntry>(
          'INSERT INTO browsers (browserKey, machineKey) VALUES (?, ?) RETURNING id, browserKey, machineKey, createdAt',
          browserKey,
          machineKey,
        )
        .one(),
    ])
    return entry
  }

  /**
   * Get the most recent entries, newest first
   * @param limit The maximum number of entries, capped at 100
   */
  getHistory(limit: number) {
    return this.entries.slice(-Math.min(limit, MAX_HISTORY)).reverse()
  }

  /**
   * Get the browser usage overall, per machine, per machine and browser, and per day and browser
   * @param days How many days to look back
   */
  getStats(days: number | 'all'): BrowserStats {
    const threshold = days === 'all' ? 0 : Math.max(0, Math.floor(Date.now() / 1000) - days * 86400)
    // Newest first, imported entries are not necessarily in the order of their ids
    const entries = this.entries
      .filter(({ createdAt }) => createdAt > threshold)
      .reverse()
      .sort((a, b) => b.createdAt - a.createdAt)

    const stats: BrowserStats = {
      totalEntries: entries.length,
      browserDistribution: createDictionary(),
      machineDistribution: createDictionary(),
      machineBrowserDistribution: createDictionary(),
      timeSeriesDistribution: createDictionary(),
    }
    for (const { browserKey, machineKey, createdAt } of entries) {
      const day = new Date(createdAt * 1000).toISOString().slice(0, 10)
      stats.machineBrowserDistribution[machineKey] ??= createDictionary()
      stats.timeSeriesDistribution[day] ??= createDictionary()

      increment(stats.browserDistribution, browserKey)
      increment(stats.machineDistribution, machineKey)
      increment(stats.machineBrowserDistribution[machineKey], browserKey)
      increment(stats.timeSeriesDistribution[day], browserKey)
    }
    return stats
  }

  /**
   * Get the browser usage as JSON response body, since dictionaries without a prototype can't be sent to the Worker
   * @param days How many days to look back
   */
  getStatsJson(days: number | 'all') {
    const { totalEntries, ...distributions } = this.getStats(days)
    return JSON.stringify({ totalEntries, days, ...distributions })
  }

  /**
   * Import existing entries, all or nothing. Only possible while nothing has been stored yet, so ids can't clash.
   * @param json The entries as JSON array, parsed here because the Worker itself only has 10 ms of CPU time
   */
  importEntries(json: string): { imported: number } | { error: string; status: 400 | 409 } {
    if (this.entries.length > 0) {
      return { error: 'There already are entries, import is only possible once', status: 409 }
    }

    const entries = parseEntries(json)
    if (typeof entries === 'string') return { error: entries, status: 400 }

    this.store(() => {
      for (const { id, browserKey, machineKey, createdAt } of entries) {
        this.ctx.storage.sql.exec(
          'INSERT INTO browsers (id, browserKey, machineKey, createdAt) VALUES (?, ?, ?, ?)',
          id,
          browserKey,
          machineKey,
          createdAt,
        )
      }
      return entries
    })
    return { imported: entries.length }
  }

  /**
   * Open a server-sent events stream that starts with the current browser and continues with every change
   */
  override fetch() {
    let client: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        client = controller
        client.enqueue(encoder.encode(`data: ${this.getBrowser()}\n\n`))
        this.liveClients.add(client)
        this.heartbeat ??= setInterval(() => this.broadcast(': ping\n\n'), HEARTBEAT_INTERVAL)
      },
      cancel: () => this.removeClient(client),
    })

    return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } })
  }

  /**
   * Store entries as rows and in chunks, then notify all live clients if the browser changed.
   * The in-memory state is only replaced once everything has been written.
   * @param insert Inserts the entries and returns them, sorted by id
   */
  private store(insert: () => BrowserEntry[]) {
    const previous = this.getBrowser()
    const { inserted, entries } = this.ctx.storage.transactionSync(() => {
      const inserted = insert()
      const entries = [...this.entries, ...inserted]
      // Full chunks never change, so only the ones from the last chunk on have to be written
      for (let index = Math.floor(this.entries.length / CHUNK_SIZE); index * CHUNK_SIZE < entries.length; index++) {
        this.ctx.storage.kv.put(getChunkKey(index), entries.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE))
      }
      return { inserted, entries }
    })
    this.entries = entries

    const current = this.getBrowser()
    if (current !== previous) this.broadcast(`data: ${current}\n\n`)
    return inserted
  }

  /**
   * Send a chunk to all live clients, dropping the ones that disconnected
   * @param chunk The server-sent events chunk
   */
  private broadcast(chunk: string) {
    const bytes = encoder.encode(chunk)
    for (const client of this.liveClients) {
      try {
        client.enqueue(bytes)
      } catch {
        this.removeClient(client)
      }
    }
  }

  /**
   * Forget a live client and stop the heartbeat with the last one, so the instance can go to sleep
   * @param client The stream of the client
   */
  private removeClient(client: ReadableStreamDefaultController<Uint8Array>) {
    this.liveClients.delete(client)
    if (this.liveClients.size > 0) return
    clearInterval(this.heartbeat)
    this.heartbeat = null
  }
}
