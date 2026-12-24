# Notes API

A small NestJS service on Bun: accounts with JWT login, notes in PostgreSQL, a Redis cache, live updates over WebSocket and Swagger UI. Copy this directory to start your own.

## Run it locally

```sh
cp .env.example .env   # then fill in the empty values
bun install
docker compose up -d --wait
bun run db:apply
bun run dev
```

Open http://127.0.0.1:3000/docs. The API refuses to start while a required variable is missing.

```js
// The token is the second subprotocol, because browsers cannot set WebSocket headers.
const socket = new WebSocket('ws://127.0.0.1:3000/events', ['notes', accessToken]);
socket.onmessage = ({ data }) => console.log(JSON.parse(data)); // { event: 'note.created', data: { … } }
```

## Deploy it

Run `bun install` once and commit `bun.lock`, because the image installs from the frozen lockfile.

```sh
docker build -t notes-api .
docker run --rm --env-file production.env notes-api bun run db:apply
docker run -d --env-file production.env -p 127.0.0.1:3000:3000 notes-api
```

Put a TLS proxy in front and rate-limit `/auth`, since every login attempt costs a password hash. Tokens last one hour and cannot be revoked earlier.

## Find your way around

| Path | Contents |
| --- | --- |
| `src/main.ts` | HTTP and WebSocket adapters, Swagger, shutdown |
| `src/config.ts` | Environment validation |
| `src/auth`, `src/notes` | Controllers, DTOs, the guard and the notes service |
| `src/bun` | Everything that calls Bun or nestjs-bun: SQL, cache, live events, passwords |
| `schema.sql` | Tables, applied by `bun run db:apply` |
| `test/e2e.ts` | End-to-end test, run by `scripts/example.sh` in the nestjs-bun repository |

- On SIGTERM the API stops accepting work, lets running requests finish, then closes Postgres and Redis. It exits with an error if that takes longer than 9 seconds.
- Events travel through Redis Pub/Sub, so they reach the owner on any instance. An event published while Redis is down is lost. Clients should reload their notes after reconnecting.
- A cached note can be up to 30 seconds old if Redis misses an invalidation.
