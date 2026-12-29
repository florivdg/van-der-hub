import { env } from 'cloudflare:workers'
import { type BrowserEntry, MAX_IMPORT_LENGTH, isValidKey } from './entry.ts'
import { readJson } from './http.ts'

/**
 * Get the single hub instance. The location hint only matters for the very first call, which creates it.
 */
const getHub = () => env.HUB.get(env.HUB.idFromName('hub'), { locationHint: 'weur' })

/**
 * Serialize an entry for API responses, with createdAt as ISO string
 * @param entry The entry as stored in the hub
 */
const toResponseEntry = (entry: BrowserEntry) => ({
  ...entry,
  createdAt: new Date(entry.createdAt * 1000).toISOString(),
})

/**
 * Handle the GET /browser/get request
 */
export const handleGetBrowser = async () => Response.json({ browser: await getHub().getBrowser() })

/**
 * Handle the GET /browser/history request
 * @param req The incoming request
 */
export const handleGetBrowserHistory = async (req: Request) => {
  const limit = Number(new URL(req.url).searchParams.get('limit') || 10)
  if (!Number.isSafeInteger(limit) || limit < 1) {
    return Response.json({ error: 'Invalid limit parameter: must be an integer >= 1' }, { status: 400 })
  }

  const entries = await getHub().getHistory(limit)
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

  return new Response(await getHub().getStatsJson(days), { headers: { 'Content-Type': 'application/json' } })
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
  const machineKey = typeof machine === 'string' ? machine : 'unknown'
  if (!isValidKey(browser) || !isValidKey(machineKey)) {
    return new Response('Invalid browser or machine value', { status: 400 })
  }

  const entry = await getHub().setBrowser(browser, machineKey)
  return Response.json([toResponseEntry(entry)])
}

/**
 * Handle the POST /browser/import request that takes over the entries of a previous deployment
 * @param req The incoming request
 */
export const handleImportBrowsers = async (req: Request) => {
  const json = await req.text()
  if (json.length > MAX_IMPORT_LENGTH) {
    return Response.json({ error: `Import too large, the maximum is ${MAX_IMPORT_LENGTH} characters` }, { status: 413 })
  }

  const result = await getHub().importEntries(json)
  if ('error' in result) return Response.json({ error: result.error }, { status: result.status })
  return Response.json(result)
}

/**
 * Handle the GET /browser/live request that sends events when the default browser changes
 * @param req The incoming request
 */
export const handleLiveBrowser = (req: Request) => getHub().fetch(req)
