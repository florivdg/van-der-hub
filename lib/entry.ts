/// The maximum length of a browser or machine key
const MAX_KEY_LENGTH = 200

/// The last second of the year 9999, also catches timestamps that are accidentally given in milliseconds
const MAX_TIMESTAMP = 253_402_300_799

/// The highest id that can be imported, which leaves plenty of safe integers for the entries that follow
const MAX_ID = 1_000_000_000_000

/// The maximum number of entries per import. The Free plan allows 100,000 row writes per day and each entry costs one,
/// so a failed migration can be started over once on the same day.
export const MAX_IMPORT_ENTRIES = 40_000

/// The maximum length of the JSON of an import, since at most 32 MiB can be passed to the hub with 2 bytes per character
export const MAX_IMPORT_LENGTH = 15_000_000

/// A browser entry as stored in the browsers table
export type BrowserEntry = {
  id: number
  browserKey: string
  machineKey: string
  /// Unix timestamp in seconds
  createdAt: number
}

/**
 * Check whether a value can be stored as key. Control characters are not allowed, since line breaks would end a
 * server-sent event early, and neither is malformed Unicode, since the database would replace it.
 * @param value The value to check
 */
export const isValidKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_KEY_LENGTH && value.isWellFormed() && !/\p{Cc}/u.test(value)

/**
 * Check whether a value is an integer within a range
 */
const isIntegerWithin = (value: unknown, min: number, max: number) =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max

/**
 * Parse and validate entries to import
 * @param json The entries as JSON array
 * @returns The entries sorted by id and without any additional properties, or a message describing the first problem
 */
export const parseEntries = (json: string): BrowserEntry[] | string => {
  let entries: unknown
  try {
    entries = JSON.parse(json)
  } catch {
    return 'Invalid JSON'
  }
  if (!Array.isArray(entries)) return 'Entries must be an array'
  if (entries.length > MAX_IMPORT_ENTRIES) return `Too many entries, the maximum is ${MAX_IMPORT_ENTRIES}`

  const parsed = new Map<number, BrowserEntry>()
  for (const [index, entry] of entries.entries()) {
    const { id, browserKey, machineKey, createdAt } = entry ?? {}
    if (!isIntegerWithin(id, 1, MAX_ID)) return `Entry ${index} has an invalid id`
    if (parsed.has(id)) return `Entry ${index} has a duplicate id`
    if (!browserKey || !isValidKey(browserKey)) return `Entry ${index} has an invalid browserKey`
    if (!isValidKey(machineKey)) return `Entry ${index} has an invalid machineKey`
    if (!isIntegerWithin(createdAt, 1, MAX_TIMESTAMP)) return `Entry ${index} has an invalid createdAt`
    parsed.set(id, { id, browserKey, machineKey, createdAt })
  }
  return [...parsed.values()].toSorted((a, b) => a.id - b.id)
}
