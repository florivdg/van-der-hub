/// The maximum length of a browser or machine key
const MAX_KEY_LENGTH = 200

/// The last second of the year 9999, also catches timestamps that are accidentally given in milliseconds
const MAX_TIMESTAMP = 253_402_300_799

/// The maximum number of entries per import. Each one costs 2 of the 100,000 row writes per day on the Free plan.
export const MAX_IMPORT_ENTRIES = 40_000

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
 * server-sent event early.
 * @param value The value to check
 */
export const isValidKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_KEY_LENGTH && !/\p{Cc}/u.test(value)

/**
 * Check whether a value is an integer within a range
 */
const isIntegerWithin = (value: unknown, min: number, max: number) =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max

/**
 * Parse and validate entries to import
 * @param json The entries as JSON array
 * @returns The entries, or a message describing the first problem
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

  const ids = new Set<number>()
  for (const [index, entry] of entries.entries()) {
    const { id, browserKey, machineKey, createdAt } = entry ?? {}
    if (!isIntegerWithin(id, 1, Number.MAX_SAFE_INTEGER - 1)) return `Entry ${index} has an invalid id`
    if (ids.has(id)) return `Entry ${index} has a duplicate id`
    if (!browserKey || !isValidKey(browserKey)) return `Entry ${index} has an invalid browserKey`
    if (!isValidKey(machineKey)) return `Entry ${index} has an invalid machineKey`
    if (!isIntegerWithin(createdAt, 0, MAX_TIMESTAMP)) return `Entry ${index} has an invalid createdAt`
    ids.add(id)
  }
  return entries
}
