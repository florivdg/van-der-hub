import { readJson } from './http.ts'

/// Check if the required environment variables are set
const { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } = Bun.env
if (!TELEGRAM_BOT_TOKEN) throw new Error('Environment variable "TELEGRAM_BOT_TOKEN" is not set!')
if (!TELEGRAM_CHAT_ID) throw new Error('Environment variable "TELEGRAM_CHAT_ID" is not set!')

/**
 * Sends a message to a Telegram chat using the provided bot token and chat ID.
 * @param message - The message to be sent.
 * @throws Error if the Telegram bot token or chat ID is not provided, or if the message fails to send.
 */
const sendTelegramMessage = async (message: string) => {
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`
  const payload = {
    chat_id: TELEGRAM_CHAT_ID,
    text: message,
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })

  return res.ok
}

/**
 * Handle the POST /noti/broadcast request
 * @param req The incoming request
 */
export const handleBroadcastMessage = async (req: Request) => {
  const { message } = await readJson(req)
  if (!message || typeof message !== 'string') {
    return new Response('Please provide a message to broadcast.', { status: 400 })
  }

  /// Broadcast via Telegram API
  const sent = await sendTelegramMessage(message)

  return Response.json({ sent })
}
