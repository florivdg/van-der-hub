import { DurableObject } from 'cloudflare:workers'

/// The browser used when no entry has been stored yet
const DEFAULT_BROWSER = 'com.apple.Safari'

/// How often a comment is sent to live clients, so proxies keep the connections open (in ms)
const HEARTBEAT_INTERVAL = 25_000

/// How long computed stats are reused while no new entry is stored, to save row reads (in ms)
const STATS_TTL = 60_000

/// A browser entry as stored in the browsers table
export type BrowserEntry = {
  id: number
  browserKey: string
  machineKey: string
  /// Unix timestamp in seconds
  createdAt: number
}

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
 * Add to the count of a key in a distribution
 * @param distribution The counts keyed by name
 * @param key The key to count
 * @param count The amount to add
 */
const add = (distribution: Distribution, key: string, count: number) => {
  distribution[key] = (distribution[key] ?? 0) + count
}

const encoder = new TextEncoder()

/**
 * The single instance that owns the current browser, its history and all live streams.
 * It is only billed while handling requests or while at least one live client is connected.
 */
export class Hub extends DurableObject<Env> {
  /// The current default browser, initialized from the most recent entry
  private current: string

  /// Streams of all connected live clients
  private liveClients = new Set<ReadableStreamDefaultController<Uint8Array>>()

  /// Only set while live clients are connected, since a running timer keeps the instance awake
  private heartbeat: ReturnType<typeof setInterval> | null = null

  /// Computed stats keyed by the requested days
  private statsCache = new Map<number | 'all', { stats: BrowserStats; expiresAt: number }>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS browsers (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        browserKey TEXT NOT NULL,
        machineKey TEXT NOT NULL,
        createdAt INTEGER DEFAULT (unixepoch()) NOT NULL
      );
      CREATE INDEX IF NOT EXISTS browsers_createdAt ON browsers (createdAt);
    `)
    this.current = this.loadCurrent()
  }

  /**
   * Get the current default browser
   */
  getBrowser() {
    return this.current
  }

  /**
   * Store a new entry and notify all live clients if the browser changed
   * @param browserKey The bundle identifier of the browser
   * @param machineKey The machine the browser was set on
   */
  setBrowser(browserKey: string, machineKey: string) {
    const entry = this.ctx.storage.sql
      .exec<BrowserEntry>(
        'INSERT INTO browsers (browserKey, machineKey) VALUES (?, ?) RETURNING id, browserKey, machineKey, createdAt',
        browserKey,
        machineKey,
      )
      .one()
    this.onEntriesChanged()
    return entry
  }

  /**
   * Get the most recent entries
   * @param limit The maximum number of entries
   */
  getHistory(limit: number) {
    return this.ctx.storage.sql
      .exec<BrowserEntry>('SELECT id, browserKey, machineKey, createdAt FROM browsers ORDER BY id DESC LIMIT ?', limit)
      .toArray()
  }

  /**
   * Get the browser usage overall, per machine, per machine and browser, and per day and browser
   * @param days How many days to look back
   */
  getStats(days: number | 'all'): BrowserStats {
    const now = Date.now()
    const cached = this.statsCache.get(days)
    if (cached && cached.expiresAt > now) return cached.stats

    const threshold = days === 'all' ? 0 : Math.floor(now / 1000) - days * 86400
    const groups = this.ctx.storage.sql.exec<{ day: string; browserKey: string; machineKey: string; count: number }>(
      `SELECT date(createdAt, 'unixepoch') AS day, browserKey, machineKey, COUNT(*) AS count
       FROM browsers WHERE createdAt > ?
       GROUP BY day, browserKey, machineKey
       ORDER BY MAX(createdAt) DESC`,
      threshold,
    )

    const stats: BrowserStats = {
      totalEntries: 0,
      browserDistribution: {},
      machineDistribution: {},
      machineBrowserDistribution: {},
      timeSeriesDistribution: {},
    }
    for (const { day, browserKey, machineKey, count } of groups) {
      stats.machineBrowserDistribution[machineKey] ??= {}
      stats.timeSeriesDistribution[day] ??= {}

      stats.totalEntries += count
      add(stats.browserDistribution, browserKey, count)
      add(stats.machineDistribution, machineKey, count)
      add(stats.machineBrowserDistribution[machineKey], browserKey, count)
      add(stats.timeSeriesDistribution[day], browserKey, count)
    }

    this.statsCache.set(days, { stats, expiresAt: now + STATS_TTL })
    return stats
  }

  /**
   * Import existing entries, all or nothing. Only possible while nothing has been stored yet, so ids can't clash.
   * @param json The entries as JSON array, parsed here because the Worker itself only has 10 ms of CPU time
   * @returns The number of imported entries, null if there already are entries
   */
  importEntries(json: string): number | null {
    if (this.getHistory(1).length > 0) return null

    const entries: BrowserEntry[] = JSON.parse(json)
    this.ctx.storage.transactionSync(() => {
      for (const { id, browserKey, machineKey, createdAt } of entries) {
        this.ctx.storage.sql.exec(
          'INSERT INTO browsers (id, browserKey, machineKey, createdAt) VALUES (?, ?, ?, ?)',
          id,
          browserKey,
          machineKey,
          createdAt,
        )
      }
    })
    this.onEntriesChanged()
    return entries.length
  }

  /**
   * Open a server-sent events stream that starts with the current browser and continues with every change
   */
  override fetch() {
    let client: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        client = controller
        client.enqueue(encoder.encode(`data: ${this.current}\n\n`))
        this.liveClients.add(client)
        this.heartbeat ??= setInterval(() => this.broadcast(': ping\n\n'), HEARTBEAT_INTERVAL)
      },
      cancel: () => this.removeClient(client),
    })

    return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } })
  }

  /**
   * Load the browser of the most recent entry
   */
  private loadCurrent() {
    return this.getHistory(1)[0]?.browserKey ?? DEFAULT_BROWSER
  }

  /**
   * Bring the in-memory state in line with the stored entries and notify all live clients if the browser changed
   */
  private onEntriesChanged() {
    this.statsCache.clear()
    const latest = this.loadCurrent()
    if (latest === this.current) return
    this.current = latest
    this.broadcast(`data: ${latest}\n\n`)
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
