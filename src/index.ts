import { Hono } from "hono";
import type { Env } from "./env";
import { oauth } from "./auth/oauth";
import { verifyHevySignature } from "./auth/crypto";
import { getCookie } from "hono/cookie";
import { RevokedError } from "./auth/tokens";
import { getSessionUser, getUser, insertEvent, pendingEvents, reclaimEvent, staleProcessingEvents } from "./db/repo";
import { isTransient, processWorkout } from "./jobs/processWorkout";
import { UndoError, undoChange } from "./jobs/undo";

const app = new Hono<{ Bindings: Env }>();

app.route("/oauth", oauth);

/** Undo a change card: session cookie → user; errors from Hevy map to 401 / 503. */
app.post("/api/changes/:id/undo", async (c) => {
  const sid = getCookie(c, "rack_session");
  const userId = sid ? await getSessionUser(c.env, sid) : null;
  if (!userId) return c.json({ error: "unauthorized" }, 401);
  try {
    return c.json(await undoChange(c.env, userId, c.req.param("id")));
  } catch (e) {
    if (e instanceof UndoError) return c.json({ error: e.status === 404 ? "not_found" : "not_undoable" }, e.status);
    if (e instanceof RevokedError) return c.json({ error: "unauthorized" }, 401);
    if (isTransient(e)) return c.json({ error: "try_again" }, 503);
    console.error(`undo failed: ${e instanceof Error ? e.name : typeof e}`);
    return c.json({ error: "failed" }, 502);
  }
});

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
