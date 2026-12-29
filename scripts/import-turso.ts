import { query } from './turso.ts'

/**
 * Copies all browser entries from Turso into a freshly deployed hub, keeping their ids and timestamps.
 * Usage: bun run import <hub url>
 */
const hubUrl = process.argv[2]
if (!hubUrl) throw new Error('Usage: bun run import <hub url>')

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

const entries = await readTurso()
console.log(`Read ${entries.length} entries from Turso`)

const { imported } = await fetchHub<{ imported: number }>('/browser/import', {
  method: 'POST',
  headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
  body: JSON.stringify(entries),
})
console.log(`Imported ${imported} entries`)

// Verify the result against what is stored in Turso now, which also reveals writes that happened in the meantime
const source = await readTurso()
const { totalEntries } = await fetchHub<{ totalEntries: number }>('/browser/stats?days=all')
const [latest] = await fetchHub<Entry[]>('/browser/history?limit=1')
const expected = source.at(-1)
if (totalEntries !== source.length || latest?.id !== expected?.id || latest?.browserKey !== expected?.browserKey) {
  throw new Error(
    `Turso has ${source.length} entries up to id ${expected?.id}, but the hub has ${totalEntries} up to id ${latest?.id}. Was the old service still in use? See the README on how to start over.`,
  )
}
console.log(`Verified, the current browser is ${latest?.browserKey ?? 'not set'}`)
