import { query } from './turso.ts'

/**
 * Copies all browser entries from Turso into a freshly deployed hub, keeping their ids and timestamps.
 * Usage: bun run import <hub url> [--verify-only]
 */
const [hubUrl, option] = process.argv.slice(2)
if (!hubUrl) throw new Error('Usage: bun run import <hub url> [--verify-only]')

const { TOKEN } = process.env
if (!TOKEN) throw new Error('Environment variable "TOKEN" is not set!')

type Entry = { id: number; browserKey: string; machineKey: string; createdAt: number }
const readTurso = () => query<Entry>('SELECT id, browserKey, machineKey, createdAt FROM browsers ORDER BY id')

/**
 * Fetch a route of the hub as JSON, failing on error responses
 */
const fetchHub = async <T>(path: string, init?: RequestInit) => {
  const res = await fetch(new URL(path, hubUrl), init)
  if (!res.ok) throw new Error(`${path} failed with status ${res.status}: ${await res.text()}`)
  return (await res.json()) as T
}

if (option !== '--verify-only') {
  const entries = await readTurso()
  console.log(`Read ${entries.length} entries from Turso`)

  const { imported } = await fetchHub<{ imported: number }>('/browser/import', {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(entries),
  })
  console.log(`Imported ${imported} entries`)
}

// Verify the result against what is stored in Turso now, which also reveals writes that happened in the meantime
const source = await readTurso()
const { totalEntries } = await fetchHub<{ totalEntries: number }>('/browser/stats?days=all')
const history = await fetchHub<(Omit<Entry, 'createdAt'> & { createdAt: string })[]>('/browser/history?limit=100')
const expectedHistory = source
  .slice(-100)
  .toReversed()
  .map((entry) => ({ ...entry, createdAt: new Date(entry.createdAt * 1000).toISOString() }))

const serialize = (entries: typeof history) =>
  JSON.stringify(entries.map(({ id, browserKey, machineKey, createdAt }) => [id, browserKey, machineKey, createdAt]))
if (totalEntries !== source.length || serialize(history) !== serialize(expectedHistory)) {
  throw new Error(
    `The hub does not match Turso. Turso has ${source.length} entries up to id ${source.at(-1)?.id}, the hub has ${totalEntries} up to id ${history[0]?.id}. Was the old service still in use? See the README on how to start over.`,
  )
}
console.log(`Verified, the current browser is ${history[0]?.browserKey ?? 'not set'}`)
