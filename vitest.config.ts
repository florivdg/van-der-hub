import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      // Fixed values, so tests never pick up the real secrets from .env
      miniflare: { bindings: { TOKEN: 'test-token', TELEGRAM_BOT_TOKEN: 'test-bot', TELEGRAM_CHAT_ID: 'test-chat' } },
    }),
  ],
})
