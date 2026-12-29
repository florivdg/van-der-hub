import { query } from './turso.ts'

/**
 * Copies all browser entries from Turso into a freshly deployed hub, keeping their ids and timestamps.
 * Usage: bun run import <hub url>
 */
const hubUrl = process.argv[2]
if (!hubUrl) throw new Error('Usage: bun run import <hub url>')

const { TOKEN } = process.env
if (!TOKEN) throw new Error('Environment variable "TOKEN" is not set!')

const entries = await query('SELECT id, browserKey, machineKey, createdAt FROM browsers ORDER BY id')
console.log(`Read ${entries.length} entries from Turso`)

const res = await fetch(new URL('/browser/import', hubUrl), {
  method: 'POST',
  headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
  body: JSON.stringify(entries),
})
if (!res.ok) throw new Error(`Import failed with status ${res.status}: ${await res.text()}`)

const { imported } = (await res.json()) as { imported: number }
console.log(`Imported ${imported} entries`)
