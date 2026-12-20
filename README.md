# Rack for Hevy

**Turns your Hevy routines into automatic progression on the weights your gym actually has.**

Independent companion for Hevy. Not affiliated with Hevy Studios.

Live: https://rack-for-hevy.denys-kozlov-work.workers.dev

| Here's what I'd do | My gym | In Hevy |
|---|---|---|
| ![Welcome preview](docs/screenshots/1-welcome.png) | ![My gym](docs/screenshots/2-gym.png) | ![Routine in Hevy with a Rack note](docs/screenshots/3-hevy-routine.png) |

## What it does

You finish a workout in Hevy. A few seconds later the routine you followed already holds next session's weights and rep targets:

- **Double progression.** Close the top of the rep range on every working set and the weight goes up. Otherwise the targets go up one rep at a time.
- **On weights your gym has.** A cable stack that jumps 52 → 59 kg gets 59, not 54.5. Rack guesses your gym from your workout history, and you can correct it under **My gym**. A weight you actually lifted is always kept and added to the gym.
- **Explained in Hevy itself.** Each changed exercise gets one pinned note, e.g. `Rack · 59 kg next: 3×12 closed at 52 kg.` Your own notes are never touched.
- **Undo.** Every change is a card in the feed with an Undo button that puts the routine back exactly as it was.

## Try it (for judges)

1. Open the live link and press **Connect Hevy**.
2. Rack reads your routines and recent workouts. It then shows **Here's what I'd do** for each routine, based on its last workout. Nothing has changed in Hevy yet.
3. Pick the routines Rack should manage and press **Turn on**. The shown changes are applied.
4. In Hevy, save a workout from one of those routines. A short or fake one is fine.
5. Within seconds the routine in Hevy is updated and a card appears in the Rack feed. **Undo** reverts it.

**Settings → Disconnect** deletes everything Rack stored about you.

## How it works

- One Cloudflare Worker: it serves the web app (Vite + Preact), handles the Hevy OAuth flow, and receives Hevy's `workout.created` webhook. The webhook's `Hevy-Signature` HMAC is verified.
- D1 (SQLite) stores the gym, the progression state, the change log for Undo, and Hevy tokens. Tokens are encrypted with AES-GCM.
- The webhook is acknowledged at once and processed in the background. A cron job every 5 minutes retries anything that failed.
- Routine updates use `PUT /v1/routines/{id}`. Everything else in the routine is copied through unchanged. Rack only ever edits routines you turned on.
- Each request runs within the Workers free plan limit of 50 subrequests. A runtime budget counter enforces it.

```
src/core     progression rules, equipment, notes, weight math (pure, unit-tested)
src/jobs     webhook processing, welcome preview, turn on, undo, cron drain
src/api      JSON API for the web app
src/auth     OAuth + sessions
src/hevy     Hevy API client
web/         the web app
migrations/  D1 schema
```

## Data and privacy

Rack reads your profile, workouts, routines and exercise templates. It writes only to routines you turned on. What is stored and why: [/privacy](https://rack-for-hevy.denys-kozlov-work.workers.dev/privacy).

## Run your own

You need a Cloudflare account and a Hevy OAuth app (developers.hevy.com → Apps).

```bash
npm install
npx wrangler d1 create rack-hevy          # put the id into wrangler.jsonc
npx wrangler d1 migrations apply rack-hevy --remote
```

In `wrangler.jsonc`, set `APP_URL` to your Worker's address. In the Hevy OAuth app, set:

- redirect URI: `<APP_URL>/oauth/callback`
- webhook URL: `<APP_URL>/hevy-webhook`
- scopes: read workouts, routines, exercises and profile; modify routines

Then set the secrets and deploy:

```bash
npx wrangler secret put HEVY_CLIENT_ID
npx wrangler secret put HEVY_CLIENT_SECRET
openssl rand -base64 32 | npx wrangler secret put TOKEN_KEY
openssl rand -base64 32 | npx wrangler secret put SESSION_KEY
npm run deploy
```

Development:

```bash
npm test            # Vitest in the Workers runtime; never calls real Hevy
npm run dev:web     # web app against a built-in fake API
```

## License

MIT
