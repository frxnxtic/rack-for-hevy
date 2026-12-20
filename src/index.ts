import { Hono } from "hono";
import type { Env } from "./env";
import { oauth } from "./auth/oauth";
import { verifyHevySignature } from "./auth/crypto";
import { api } from "./api/routes";
import { getUser, insertEvent, pendingEvents, reclaimEvent, staleProcessingEvents } from "./db/repo";
import { processWorkout } from "./jobs/processWorkout";
import { budgetOf, withBudget } from "./budget";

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

/** Stale claims put back per run: one subrequest each. */
const RECLAIM_CAP = 3;
/** Events processed per run at most (Ruling N)... */
const EVENTS_PER_DRAIN = 2;
/** ...and each only while this many subrequests are left (worst case with a token refresh). */
const EVENT_COST = 24;

const STALE_CLAIM_MS = 10 * 60_000;

/**
 * Every 5 minutes: reclaim a few events stuck in processing, then retry pending ones within the
 * invocation's subrequest budget. Events not reached are not touched (no attempt is burned);
 * the first transient failure (D1, Hevy, budget) ends the run, the next run continues.
 */
export async function drainPending(env: Env): Promise<void> {
  const budget = budgetOf(env);
  const left = () => budget?.remaining() ?? Infinity;
  try {
    const cutoff = Date.now() - STALE_CLAIM_MS;
    for (const e of await staleProcessingEvents(env, cutoff, RECLAIM_CAP)) {
      await reclaimEvent(env, e.hevy_user_id, e.workout_id, cutoff);
    }
    for (const e of await pendingEvents(env, EVENTS_PER_DRAIN)) {
      if (left() < EVENT_COST) return;
      if ((await processWorkout(env, e.hevy_user_id, e.workout_id)) === "retry") return;
    }
  } catch (e) {
    console.error(`drainPending stopped: ${e instanceof Error ? e.name : typeof e}`);
  }
}

export default {
  // Each invocation gets its own subrequest budget (fetches + D1 queries, Ruling N).
  fetch: (req: Request, env: Env, ctx?: ExecutionContext) => app.fetch(req, withBudget(env), ctx),
  scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(drainPending(withBudget(env)));
  },
} satisfies ExportedHandler<Env>;
