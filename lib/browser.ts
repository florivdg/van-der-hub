import { env } from 'cloudflare:workers'
import { readJson } from './http.ts'
import type { BrowserEntry } from './hub.ts'

/// The maximum number of entries returned by the public history, to save row reads
const MAX_HISTORY_LIMIT = 100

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

  const entries = await getHub().getHistory(Math.min(limit, MAX_HISTORY_LIMIT))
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

  const { totalEntries, ...distributions } = await getHub().getStats(days)
  return Response.json({ totalEntries, days, ...distributions })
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

  const entry = await getHub().setBrowser(browser, typeof machine === 'string' ? machine : 'unknown')
  return Response.json([toResponseEntry(entry)])
}

/**
 * Handle the POST /browser/import request that takes over the entries of a previous deployment
 * @param req The incoming request
 */
export const handleImportBrowsers = async (req: Request) => {
  const imported = await getHub().importEntries(await req.text())
  if (imported === null) {
    return Response.json({ error: 'There already are entries, import is only possible once' }, { status: 409 })
  }
  return Response.json({ imported })
}

/**
 * Handle the GET /browser/live request that sends events when the default browser changes
 * @param req The incoming request
 */
export const handleLiveBrowser = (req: Request) => getHub().fetch(req)
