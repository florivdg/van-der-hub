# VanDerHub

This tool serves as a central hub for utilities and dynamic server-based features on my personal website, flori.dev.

## Usage

```shell
bun run dev    # watch mode
bun run start
```

Make sure to set environment variables in a `.env` file, see `.env.sample` for an example. Bun loads it automatically.

## Deployment

The service runs as a single Docker container, browser entries are stored in Turso (see `schema.sql`).

```shell
docker compose up -d --build
```

The container listens on `127.0.0.1:8000`, put a reverse proxy in front of it for TLS.
