import {
  closeLiveClients,
  handleGetBrowser,
  handleGetBrowserHistory,
  handleGetBrowserStats,
  handleLiveBrowser,
  handleSetBrowser,
} from './lib/browser.ts'
import { handleCorsPreflight, withBearerAuth, withCors } from './lib/http.ts'
import { handleBroadcastMessage } from './lib/noti.ts'

// Wrap the live handler once, so it isn't recreated on every request
const handleLiveBrowserWithCors = withCors(handleLiveBrowser)

// Start the server
const server = Bun.serve({
  port: 8000,

  // Close idle connections, the live stream opts out of this below
  idleTimeout: 30,

  // Define the routes
  routes: {
    '/browser/get': { GET: handleGetBrowser },
    '/browser/set': { POST: withBearerAuth(handleSetBrowser) },
    '/browser/live': {
      // Bun does not count streamed writes as activity, so the idle timeout would cut the stream despite its heartbeat
      GET: (req, server) => {
        server.timeout(req, 0)
        return handleLiveBrowserWithCors(req)
      },
      OPTIONS: handleCorsPreflight,
    },
    '/browser/history': { GET: handleGetBrowserHistory },
    '/browser/stats': { GET: withCors(handleGetBrowserStats), OPTIONS: handleCorsPreflight },
    '/noti/broadcast': { POST: withBearerAuth(handleBroadcastMessage) },
  },

  // Answer all unknown routes with a JSON 404
  fetch: () => Response.json({ success: false, message: '404 Not Found' }, { status: 404 }),

  // Log unexpected errors and answer with a JSON 500
  error: (error) => {
    console.error(error)
    return Response.json({ success: false, message: 'Internal Server Error' }, { status: 500 })
  },
})

/// How long in-flight requests may take to finish on shutdown, below Docker's 10s stop timeout (in ms)
const SHUTDOWN_TIMEOUT = 8_000

/**
 * Stop accepting requests, end the live streams and give in-flight requests time to finish before exiting
 */
const shutdown = async () => {
  const stopped = server.stop()
  closeLiveClients()
  await Promise.race([stopped, Bun.sleep(SHUTDOWN_TIMEOUT)])
  process.exit(0)
}

// Shut down on stop signals, Bun ignores them without a handler when running as PID 1 in Docker
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, shutdown)
}

console.log(`Listening on ${server.url}`)
