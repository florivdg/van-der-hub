# VanDerHub

This tool serves as a central hub for utilities and dynamic server-based features on my personal website, flori.dev.

It runs as a Cloudflare Worker with a single Durable Object, which keeps the browser history in its own SQLite storage and serves all live streams. It is built to stay within the Workers Free plan.

## Usage

```shell
bun install
bun run dev        # local server with local storage
bun run test
bun run typecheck  # also generates the types the linter needs
bun run check      # formatting and linting, `bun run format` fixes the formatting
```

Make sure to set environment variables in a `.env` file, see `.env.sample` for an example. Wrangler loads it automatically.

## Deployment

Put the secrets `TOKEN`, `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` into `.env.production` (ignored by git, and with nothing else in it), then deploy:

```shell
bunx wrangler deploy --secrets-file .env.production   # first deployment
bun run deploy                                        # afterwards
```

### Importing existing entries from Turso

The import only works while the hub has no entries yet, so follow this order:

1. Stop everything that calls `/browser/set` on the old service. Entries stored there after the import would be lost.
2. Deploy the hub, but don't point any client to it yet.
3. Put the `TURSO_*` variables and the deployed `TOKEN` into `.env` and run the import, which also verifies the result:

   ```shell
   bun run import https://van-der-hub.<subdomain>.workers.dev
   ```

4. Compare `/browser/get` of both services. The Deno version kept the current browser separately, so it may differ from the latest entry. If it does, set it once on the new hub.
5. Point all clients to the new hub and turn them back on.

If the script fails after the import itself, for example because of a network error, repeat only the verification with `bun run import <url> --verify-only`.

If the hub really doesn't match Turso, start over with `bunx wrangler delete`, which deletes the hub including its entries, and continue with step 2. The Free plan allows 100,000 row writes per day and each entry costs one, so with a large history wait until 00:00 UTC before a third attempt.

An import can have up to 40,000 entries and 15 million characters of JSON.
