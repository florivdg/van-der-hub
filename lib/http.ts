import { timingSafeEqual } from 'node:crypto'

/// A route handler as passed to Bun.serve
type Handler = (req: Request) => Response | Promise<Response>

/// Check if the required environment variables are set
const TOKEN = Bun.env.TOKEN
if (!TOKEN) throw new Error('Environment variable "TOKEN" is not set!')

/// The origins allowed to access CORS-enabled routes
const ALLOWED_ORIGINS = ['http://localhost:4321', 'https://flori.dev']

/**
 * Hash a value, so tokens of different lengths can be compared in constant time
 * @param value The value to hash
 */
const digest = (value: string) => new Bun.CryptoHasher('sha256').update(value).digest()
const expectedTokenDigest = digest(TOKEN)

/**
 * Wrap a handler so it only runs for requests carrying the correct bearer token
 * @param handler The handler to protect
 */
export const withBearerAuth =
  (handler: Handler): Handler =>
  (req) => {
    const token = req.headers.get('Authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]
    if (!token || !timingSafeEqual(digest(token), expectedTokenDigest)) {
      return Response.json(
        { success: false, message: 'Unauthorized' },
        { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } },
      )
    }
    return handler(req)
  }

/**
 * Set the CORS headers if the request comes from an allowed origin
 * @param req The incoming request
 * @param headers The response headers to extend
 */
const setCorsHeaders = (req: Request, headers: Headers) => {
  const origin = req.headers.get('Origin')
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers.set('Access-Control-Allow-Origin', origin)
  }
  headers.append('Vary', 'Origin')
}

/**
 * Wrap a handler so its responses carry CORS headers for the allowed origins
 * @param handler The handler to extend
 */
export const withCors =
  (handler: Handler): Handler =>
  async (req) => {
    const res = await handler(req)
    setCorsHeaders(req, res.headers)
    return res
  }

/**
 * Handle CORS preflight requests for the allowed origins
 * @param req The incoming OPTIONS request
 */
export const handleCorsPreflight = (req: Request) => {
  const headers = new Headers({ 'Access-Control-Allow-Methods': 'GET, OPTIONS' })
  const requestedHeaders = req.headers.get('Access-Control-Request-Headers')
  if (requestedHeaders) {
    headers.set('Access-Control-Allow-Headers', requestedHeaders)
  }
  setCorsHeaders(req, headers)
  return new Response(null, { status: 204, headers })
}

/**
 * Read the request body as JSON object, invalid bodies result in an empty object
 * @param req The incoming request
 */
export const readJson = async (req: Request): Promise<Record<string, unknown>> => {
  const body: unknown = await req.json().catch(() => null)
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
}
