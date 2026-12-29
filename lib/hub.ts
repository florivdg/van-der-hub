import { DurableObject } from 'cloudflare:workers'
import { type BrowserEntry, parseEntries } from './entry.ts'

/// The browser used when no entry has been stored yet
const DEFAULT_BROWSER = 'com.apple.Safari'

/// How many of the most recent entries are kept in memory, which is also the maximum the history returns
const MAX_HISTORY = 100

/// How often a comment is sent to live clients, so proxies keep the connections open (in ms)
const HEARTBEAT_INTERVAL = 25_000

/// The storage key of the daily totals
const TOTALS_KEY = 'dailyTotals'

/// How often a browser was set on a machine
type Group = { browserKey: string; machineKey: string; count: number }

/// The groups of each day (yyyy-mm-dd), the most recently used one first
type DailyTotals = Map<string, Group[]>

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
 * Add to the count of a key in a distribution
 * @param distribution The counts keyed by name
 * @param key The key to count
 * @param count The amount to add
 */
const add = (distribution: Distribution, key: string, count: number) => {
  distribution[key] = (distribution[key] ?? 0) + count
}

/**
 * Get the UTC day of a timestamp as yyyy-mm-dd
 * @param timestamp The Unix timestamp in seconds
 */
const toDay = (timestamp: number) => new Date(timestamp * 1000).toISOString().slice(0, 10)

/**
 * Count an entry in the daily totals
 * @param totals The totals to update
 * @param entry The entry to count
 */
const countEntry = (totals: DailyTotals, { browserKey, machineKey, createdAt }: BrowserEntry) => {
  const day = toDay(createdAt)
  const groups = totals.get(day) ?? []
  const isSameGroup = (group: Group) => group.browserKey === browserKey && group.machineKey === machineKey
  const count = (groups.find(isSameGroup)?.count ?? 0) + 1
  totals.set(day, [{ browserKey, machineKey, count }, ...groups.filter((group) => !isSameGroup(group))])
}

const encoder = new TextEncoder()

/**
 * The single instance that owns the current browser, its history and all live streams.
 * It is only billed while handling requests or while at least one live client is connected.
 *
 * The public routes are answered from memory as far as possible, and what is loaded on wake-up does not grow with the
 * history. That way the daily request limit is reached before the row read limit, which would take down the instance.
 */
export class Hub extends DurableObject<Env> {
  /// The most recent entries, newest first
  private recent: BrowserEntry[]

  /// Totals of all entries, stored as a single record next to the entries they are computed from
  private totals: DailyTotals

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
      );
      CREATE INDEX IF NOT EXISTS browsers_createdAt ON browsers (createdAt);
    `)
    this.recent = this.loadRecent()
    this.totals = ctx.storage.kv.get<DailyTotals>(TOTALS_KEY) ?? new Map()
  }

  /**
   * Get the current default browser, which is the one of the most recent entry
   */
  getBrowser() {
    return this.recent[0]?.browserKey ?? DEFAULT_BROWSER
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
   * Get the most recent entries
   * @param limit The maximum number of entries, capped at 100
   */
  getHistory(limit: number) {
    return this.recent.slice(0, limit)
  }

  /**
   * Get the browser usage overall, per machine, per machine and browser, and per day and browser
   * @param days How many days to look back
   */
  getStats(days: number | 'all'): BrowserStats {
    const threshold = days === 'all' ? 0 : Math.max(0, Math.floor(Date.now() / 1000) - days * 86400)
    const firstDay = toDay(threshold)

    const stats: BrowserStats = {
      totalEntries: 0,
      browserDistribution: createDictionary(),
      machineDistribution: createDictionary(),
      machineBrowserDistribution: createDictionary(),
      timeSeriesDistribution: createDictionary(),
    }
    const addGroups = (day: string, groups: Iterable<Group>) => {
      for (const { browserKey, machineKey, count } of groups) {
        stats.machineBrowserDistribution[machineKey] ??= createDictionary()
        stats.timeSeriesDistribution[day] ??= createDictionary()

        stats.totalEntries += count
        add(stats.browserDistribution, browserKey, count)
        add(stats.machineDistribution, machineKey, count)
        add(stats.machineBrowserDistribution[machineKey], browserKey, count)
        add(stats.timeSeriesDistribution[day], browserKey, count)
      }
    }

    // All days after the first one are fully covered, so their totals can be used
    const fullDays = [...this.totals].filter(([day]) => day > firstDay).sort(([a], [b]) => (a < b ? 1 : -1))
    for (const [day, groups] of fullDays) addGroups(day, groups)

    // The first day is only partly covered, so its entries have to be counted
    if (this.totals.has(firstDay)) {
      const nextDay = (Math.floor(threshold / 86400) + 1) * 86400
      const groups = this.ctx.storage.sql.exec<Group>(
        `SELECT browserKey, machineKey, COUNT(*) AS count
         FROM browsers WHERE createdAt > ? AND createdAt < ?
         GROUP BY browserKey, machineKey
         ORDER BY MAX(createdAt) DESC`,
        threshold,
        nextDay,
      )
      addGroups(firstDay, groups)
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
    if (this.recent.length > 0) {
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
   * Load the most recent entries, newest first
   */
  private loadRecent() {
    return this.ctx.storage.sql
      .exec<BrowserEntry>(
        'SELECT id, browserKey, machineKey, createdAt FROM browsers ORDER BY id DESC LIMIT ?',
        MAX_HISTORY,
      )
      .toArray()
  }

  /**
   * Store entries together with the updated totals, then notify all live clients if the browser changed.
   * The in-memory state is only replaced once everything has been written.
   * @param insert Inserts the entries and returns them
   */
  private store(insert: () => BrowserEntry[]) {
    const previous = this.getBrowser()
    const totals = structuredClone(this.totals)
    const entries = this.ctx.storage.transactionSync(() => {
      const inserted = insert()
      // Oldest first, so the most recently used group of a day ends up in front
      for (const entry of inserted.toSorted((a, b) => a.createdAt - b.createdAt)) countEntry(totals, entry)
      this.ctx.storage.kv.put(TOTALS_KEY, totals)
      return inserted
    })
    this.totals = totals
    this.recent = [...entries, ...this.recent].sort((a, b) => b.id - a.id).slice(0, MAX_HISTORY)

    const current = this.getBrowser()
    if (current !== previous) this.broadcast(`data: ${current}\n\n`)
    return entries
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
