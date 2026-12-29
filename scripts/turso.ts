/// Check if the required environment variables are set
const { TURSO_DATABASE_URL, TURSO_AUTH_TOKEN } = process.env
if (!TURSO_DATABASE_URL) throw new Error('Environment variable "TURSO_DATABASE_URL" is not set!')
if (!TURSO_AUTH_TOKEN) throw new Error('Environment variable "TURSO_AUTH_TOKEN" is not set!')

/// The HTTP API endpoint derived from the libsql:// URL (plain http is kept for local dev servers)
const databaseUrl = new URL(TURSO_DATABASE_URL)
const endpoint = `${databaseUrl.protocol === 'http:' ? 'http' : 'https'}://${databaseUrl.host}/v2/pipeline`

/// A value as encoded by the Turso HTTP API
type TursoValue =
  | { type: 'null' }
  | { type: 'integer'; value: string }
  | { type: 'float'; value: number }
  | { type: 'text'; value: string }
  | { type: 'blob'; base64: string }

/// A statement result as returned by the Turso HTTP API
type TursoResult =
  | { type: 'ok'; response: { result: { cols: { name: string }[]; rows: TursoValue[][] } } }
  | { type: 'error'; error: { message: string } }

/// The argument types that can be bound to a statement
type Arg = string | number | null

/**
 * Encode a JavaScript value as a Turso HTTP API argument
 * @param arg The value to encode
 */
const encode = (arg: Arg): TursoValue => {
  if (arg === null) return { type: 'null' }
  if (typeof arg === 'string') return { type: 'text', value: arg }
  // Larger integers stringify in exponent notation (e.g. "1e+21"), which Turso rejects, so they are sent as floats
  return Number.isSafeInteger(arg) ? { type: 'integer', value: String(arg) } : { type: 'float', value: arg }
}

/**
 * Decode a Turso HTTP API value, integers arrive as strings
 * @param value The value to decode
 */
const decode = (value: TursoValue) => {
  switch (value.type) {
    case 'null':
      return null
    case 'integer':
      return Number(value.value)
    case 'blob':
      return value.base64
    default:
      return value.value
  }
}

/**
 * Execute a single SQL statement against Turso via its HTTP API
 * @param sql The SQL statement with `?` placeholders
 * @param args The values bound to the placeholders
 * @returns The resulting rows as objects keyed by column name
 */
export const query = async <T>(sql: string, args: Arg[] = []): Promise<T[]> => {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TURSO_AUTH_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      requests: [{ type: 'execute', stmt: { sql, args: args.map(encode) } }, { type: 'close' }],
    }),
  })

  if (!res.ok) {
    throw new Error(`Turso request failed with status ${res.status}: ${await res.text()}`)
  }

  const { results } = (await res.json()) as { results: TursoResult[] }
  const [result] = results
  if (result.type === 'error') {
    throw new Error(`Turso query failed: ${result.error.message}`)
  }

  const { cols, rows } = result.response.result
  return rows.map((row) => Object.fromEntries(cols.map((col, i) => [col.name, decode(row[i])])) as T)
}
