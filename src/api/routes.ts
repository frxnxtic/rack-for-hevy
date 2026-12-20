import { Hono, type Context } from "hono";
import { deleteCookie, getCookie } from "hono/cookie";
import type { Env } from "../env";
import { RevokedError } from "../auth/tokens";
import type { EquipmentSpec } from "../core/equipment";
import { DbError, db } from "../db/dbCall";
import {
  deleteEquipment,
  deleteUser,
  feedPage,
  getEquipmentRow,
  getSessionUser,
  getUser,
  insertEquipmentStmt,
  listEquipment,
  listManagedRoutines,
  liveChangesSince,
  setManagedStmt,
  updateEquipment,
  upsertMappingStmt,
} from "../db/repo";
import { HevyApiError, HevyClient } from "../hevy/client";
import { buildWelcome, loadGym, turnOn, unmanagedOf, type TurnOnInput } from "../jobs/preview";
import { isTransient } from "../jobs/processWorkout";
import { UndoError, undoChange } from "../jobs/undo";
import type { ExerciseChange } from "../core/hevyMap";
import { ApiError } from "./errors";
import { SpecError, parseSpec } from "./equipmentSpec";

const SESSION_COOKIE = "rack_session";
const FEED_PAGE = 20;
const MAX_ROUTINES_PER_TURN_ON = 100;

type Vars = { userId: string };
export const api = new Hono<{ Bindings: Env; Variables: Vars }>();
type Ctx = Context<{ Bindings: Env; Variables: Vars }>;

/** Session cookie -> user; 401 otherwise. */
api.use("*", async (c, next) => {
  const sid = getCookie(c, SESSION_COOKIE);
  const userId = sid ? await db(getSessionUser(c.env, sid)) : null; // a D1 failure is a 503, not a logout
  if (!userId) return c.json({ error: "unauthorized" }, 401);
  c.set("userId", userId);
  await next();
});

/** One place that maps failures to statuses: 401 revoked, 503 transient, 404/400 for ApiError and friends. */
api.onError((e, c) => {
  if (e instanceof ApiError) return c.json({ error: e.code, ...(e.detail ? { detail: e.detail } : {}) }, e.status);
  if (e instanceof SpecError) return c.json({ error: "invalid_spec", detail: e.detail }, 400);
  if (e instanceof UndoError) return c.json({ error: e.code }, e.status);
  if (e instanceof RevokedError) {
    deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
    return c.json({ error: "unauthorized" }, 401);
  }
  if (e instanceof HevyApiError && e.status === 404) return c.json({ error: "not_found" }, 404);
  if (isTransient(e) || e instanceof DbError) return c.json({ error: "try_again" }, 503);
  console.error(`api failed: ${e instanceof Error ? e.name : typeof e}`);
  return c.json({ error: "failed" }, 502);
});

async function body(c: Ctx): Promise<Record<string, unknown>> {
  let v: unknown;
  try {
    v = await c.req.json();
  } catch {
    throw new ApiError(400, "bad_request", "body must be JSON");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new ApiError(400, "bad_request", "body must be an object");
  return v as Record<string, unknown>;
}

function nameOf(v: unknown): string {
  const n = typeof v === "string" ? v.trim() : "";
  if (n.length < 1 || n.length > 100) throw new ApiError(400, "bad_request", "name must be 1–100 characters");
  return n;
}

const user = (c: Ctx) => c.get("userId");

// ---- Profile ----

api.get("/me", async (c) => {
  const u = await db(getUser(c.env, user(c)));
  if (!u) return c.json({ error: "unauthorized" }, 401);
  return c.json({ username: u.username ?? "", weightUnit: u.weight_unit === "lbs" ? "lbs" : "kg" });
});

api.post("/disconnect", async (c) => {
  await db(deleteUser(c.env, user(c)));
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
  return c.body(null, 204);
});

// ---- Welcome ----

api.get("/welcome", async (c) => c.json(await buildWelcome(c.env, user(c))));

api.post("/welcome/turn-on", async (c) => {
  const b = await body(c);
  const ids = b.routineIds;
  if (!Array.isArray(ids) || ids.length > MAX_ROUTINES_PER_TURN_ON || !ids.every((x) => typeof x === "string" && x.length > 0)) {
    throw new ApiError(400, "bad_request", "routineIds must be an array of ids");
  }
  const ranges = b.defaultRangeFor ?? [];
  if (
    !Array.isArray(ranges) ||
    !ranges.every((r) => typeof r?.routineId === "string" && Number.isInteger(r?.position) && r.position >= 0)
  ) {
    throw new ApiError(400, "bad_request", "defaultRangeFor must be an array of { routineId, position }");
  }
  const settled = b.settled ?? [];
  if (!Array.isArray(settled) || !settled.every((x) => typeof x === "string")) throw new ApiError(400, "bad_request", "settled must be an array of ids");
  const input: TurnOnInput = { routineIds: ids as string[], defaultRangeFor: ranges as TurnOnInput["defaultRangeFor"], settled: settled as string[] };
  return c.json({ results: await turnOn(c.env, user(c), input) });
});

// ---- Routines ----

api.get("/routines", async (c) => {
  const uid = user(c);
  const [routines, managed, gym] = await Promise.all([new HevyClient(c.env, uid).getRoutines(), db(listManagedRoutines(c.env, uid)), db(listEquipment(c.env, uid))]);
  const on = new Map(managed.map((m) => [m.routine_id, m.enabled === 1]));
  const mapped = new Set(gym.mappings.map((m) => m.exercise_template_id));
  return c.json({ routines: routines.map((r) => ({ id: r.id, title: r.title, enabled: on.get(r.id) ?? false, unmanagedCount: unmanagedOf(r, mapped).length })) });
});

api.put("/routines", async (c) => {
  const b = await body(c);
  if (typeof b.routineId !== "string" || !b.routineId || typeof b.enabled !== "boolean") {
    throw new ApiError(400, "bad_request", "expected { routineId, enabled }");
  }
  const routine = await new HevyClient(c.env, user(c)).getRoutine(b.routineId); // 404 if it is not the user's
  await db(setManagedStmt(c.env, user(c), routine.id, b.enabled, routine.title).run());
  return c.json({ id: routine.id, title: routine.title, enabled: b.enabled });
});

// ---- Gym ----

api.get("/equipment", async (c) => c.json({ equipment: await loadGym(c.env, user(c)) }));

api.post("/equipment", async (c) => {
  const b = await body(c);
  const name = nameOf(b.name);
  const spec = parseSpec(b.spec);
  const id = crypto.randomUUID();
  await db(insertEquipmentStmt(c.env, user(c), id, name, JSON.stringify(spec)).run());
  return c.json({ id, name, spec, templateIds: [], exercises: [] }, 201);
});

api.put("/equipment/:id", async (c) => {
  const b = await body(c);
  const name = nameOf(b.name);
  const spec = parseSpec(b.spec);
  if (!(await db(updateEquipment(c.env, user(c), c.req.param("id"), name, JSON.stringify(spec))))) throw new ApiError(404, "not_found");
  const item = (await loadGym(c.env, user(c))).find((e) => e.id === c.req.param("id"));
  return c.json(item ?? { id: c.req.param("id"), name, spec, templateIds: [], exercises: [] });
});

api.delete("/equipment/:id", async (c) => {
  if (!(await db(deleteEquipment(c.env, user(c), c.req.param("id"))))) throw new ApiError(404, "not_found");
  return c.body(null, 204);
});

api.put("/exercise-equipment/:templateId", async (c) => {
  const templateId = c.req.param("templateId");
  const b = await body(c);
  if (typeof b.equipmentId !== "string") throw new ApiError(400, "bad_request", "equipmentId is required");
  if (b.title !== undefined && (typeof b.title !== "string" || b.title.length > 200)) throw new ApiError(400, "bad_request", "bad title");
  if (!(await db(getEquipmentRow(c.env, user(c), b.equipmentId)))) throw new ApiError(404, "not_found");
  await db(upsertMappingStmt(c.env, user(c), templateId, b.equipmentId, (b.title as string | undefined) ?? null).run());
  return c.body(null, 204);
});

// ---- Feed and undo ----

type Item = ExerciseChange & { undoable: boolean; supersededAt: number | null };

api.get("/changes", async (c) => {
  let after: { createdAt: number; id: string } | null = null;
  const cursor = c.req.query("cursor");
  if (cursor !== undefined) {
    const i = cursor.indexOf(":");
    const at = Number(cursor.slice(0, i));
    if (i < 1 || !Number.isInteger(at) || i === cursor.length - 1) throw new ApiError(400, "bad_request", "bad cursor");
    after = { createdAt: at, id: cursor.slice(i + 1) };
  }
  const uid = user(c);
  const rows = await db(feedPage(c.env, uid, after, FEED_PAGE + 1));
  const page = rows.slice(0, FEED_PAGE);

  // Cards that came later in the same routine and are still live supersede positions of older ones.
  const since = new Map<string, number>();
  for (const r of page) since.set(r.routine_id, Math.min(since.get(r.routine_id) ?? Infinity, r.created_at));
  const later = new Map<string, { created_at: number; positions: Set<number> }[]>();
  for (const [routineId, from] of since) {
    const live = await db(liveChangesSince(c.env, uid, routineId, from));
    later.set(
      routineId,
      live.map((l) => ({ created_at: l.created_at, positions: new Set((JSON.parse(l.items_json) as ExerciseChange[]).map((i) => i.position)) })),
    );
  }

  const routineTitles = new Map((await db(listManagedRoutines(c.env, uid))).map((m) => [m.routine_id, m.title]));
  const changes = page.map((r) => {
    const live = r.undone_at === null;
    const items: Item[] = (JSON.parse(r.items_json) as ExerciseChange[]).map((it) => {
      const supers = (later.get(r.routine_id) ?? []).filter((l) => l.created_at > r.created_at && l.positions.has(it.position));
      const supersededAt = supers.length ? Math.min(...supers.map((l) => l.created_at)) : null;
      return { ...it, undoable: live && supersededAt === null, supersededAt };
    });
    return {
      id: r.id,
      routineId: r.routine_id,
      routineTitle: routineTitles.get(r.routine_id) ?? null,
      workoutId: r.workout_id,
      createdAt: r.created_at,
      undoneAt: r.undone_at,
      undoable: items.some((i) => i.undoable),
      items,
    };
  });
  const last = page[page.length - 1];
  return c.json({ changes, nextCursor: rows.length > FEED_PAGE && last ? `${last.created_at}:${last.id}` : null });
});

api.post("/changes/:id/undo", async (c) => c.json(await undoChange(c.env, user(c), c.req.param("id"))));
