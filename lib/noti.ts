import { env } from 'cloudflare:workers'
import { readJson } from './http.ts'

/**
 * Sends a message to a Telegram chat using the provided bot token and chat ID.
 * @param message - The message to be sent.
 * @returns Whether Telegram accepted the message
 */
const sendTelegramMessage = async (message: string) => {
  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`
  const payload = {
    chat_id: env.TELEGRAM_CHAT_ID,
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
