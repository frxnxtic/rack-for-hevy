import { Hono } from "hono";
import type { Env } from "./env";
import { oauth } from "./auth/oauth";
import { verifyHevySignature } from "./auth/crypto";
import { api } from "./api/routes";
import { getUser, insertEvent, pendingEvents, reclaimEvent, staleProcessingEvents } from "./db/repo";
import { processWorkout } from "./jobs/processWorkout";

const app = new Hono<{ Bindings: Env }>();

app.route("/oauth", oauth);

app.route("/api", api);

app.get("/healthz", (c) => c.text("ok"));

/** Hevy webhook: verify, queue, answer 200 before any Hevy API call; work continues in waitUntil. */
app.post("/hevy-webhook", async (c) => {
  const raw = await c.req.text();
  if (!(await verifyHevySignature(raw, c.req.header("Hevy-Signature") ?? null, c.env.HEVY_CLIENT_SECRET))) {
    return c.text("invalid signature", 401);
  }
  let body: { type?: unknown; workoutId?: unknown; userId?: unknown };
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    return c.text("bad request", 400);
  }
  if (body?.workoutId == null || body.userId == null) return c.text("bad request", 400);
  if (body.type !== undefined && body.type !== "workout.created") return c.text("ok");

  const userId = String(body.userId);
  const workoutId = String(body.workoutId);
  if (!(await getUser(c.env, userId))) return c.text("ok");

  await insertEvent(c.env, userId, workoutId);
  c.executionCtx.waitUntil(processWorkout(c.env, userId, workoutId).catch(() => undefined));
  return c.text("ok");
});

const CRON_BATCH = 20;

const STALE_CLAIM_MS = 10 * 60_000;

/** Every 5 minutes: reclaim events stuck in processing, then retry pending ones. */
async function drainPending(env: Env): Promise<void> {
  const cutoff = Date.now() - STALE_CLAIM_MS;
  for (const e of await staleProcessingEvents(env, cutoff, CRON_BATCH)) {
    await reclaimEvent(env, e.hevy_user_id, e.workout_id, cutoff).catch(() => false);
  }
  for (const e of await pendingEvents(env, CRON_BATCH)) {
    await processWorkout(env, e.hevy_user_id, e.workout_id).catch(() => undefined);
  }
}

export default {
  fetch: app.fetch,
  scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(drainPending(env));
  },
} satisfies ExportedHandler<Env>;
