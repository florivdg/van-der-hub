import {
  handleGetBrowser,
  handleGetBrowserHistory,
  handleGetBrowserStats,
  handleImportBrowsers,
  handleLiveBrowser,
  handleSetBrowser,
} from './lib/browser.ts'
import { type Handler, handleCorsPreflight, withBearerAuth, withCors } from './lib/http.ts'
import { handleBroadcastMessage } from './lib/noti.ts'

export { Hub } from './lib/hub.ts'

// Define the routes, unknown ones never reach the hub
const routes = new Map<string, Handler>([
  ['GET /browser/get', handleGetBrowser],
  ['POST /browser/set', withBearerAuth(handleSetBrowser)],
  ['GET /browser/live', withCors(handleLiveBrowser)],
  ['OPTIONS /browser/live', handleCorsPreflight],
  ['GET /browser/history', handleGetBrowserHistory],
  ['GET /browser/stats', withCors(handleGetBrowserStats)],
  ['OPTIONS /browser/stats', handleCorsPreflight],
  ['POST /browser/import', withBearerAuth(handleImportBrowsers)],
  ['POST /noti/broadcast', withBearerAuth(handleBroadcastMessage)],
])

export default {
  async fetch(req) {
    const handler = routes.get(`${req.method} ${new URL(req.url).pathname}`)

    // Answer all unknown routes with a JSON 404
    if (!handler) return Response.json({ success: false, message: '404 Not Found' }, { status: 404 })

    // Log unexpected errors and answer with a JSON 500
    try {
      return await handler(req)
    } catch (error) {
      console.error(error)
      return Response.json({ success: false, message: 'Internal Server Error' }, { status: 500 })
    }
  },
} satisfies ExportedHandler<Env>
