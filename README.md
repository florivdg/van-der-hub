# VanDerHub

This tool serves as a central hub for utilities and dynamic server-based features on my personal website, flori.dev.

It runs as a Cloudflare Worker with a single Durable Object, which keeps the browser history in its own SQLite storage and serves all live streams. It is built to stay within the Workers Free plan.

## Usage

```shell
bun install
bun run dev        # local server with local storage
bun run test
bun run typecheck
```

Make sure to set environment variables in a `.env` file, see `.env.sample` for an example. Wrangler loads it automatically.

## Deployment

Set the secrets `TOKEN`, `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`, then deploy:

```shell
bunx wrangler deploy --secrets-file <file>   # first deployment, a dotenv file with only these three secrets
bun run deploy                               # afterwards
```

### Importing existing entries from Turso

Import the entries right after the first deployment. This only works while the hub has no entries yet, so do it before anything calls `/browser/set`. It needs the `TURSO_*` variables and the deployed `TOKEN` in `.env`.

```shell
bun run import https://van-der-hub.<subdomain>.workers.dev
```
