import { SELF, env } from "cloudflare:test";
import type { HevyRoutine, HevyWorkout, PutRoutineBody, HevyExerciseTemplate, HevyHistoryEntry } from "../../src/hevy/types";
import { json, seedUser, stubFetch } from "../helpers";
import { clone, routine as pullRoutine, workout as pullWorkout } from "../jobs/setup";

export { clone, pullRoutine, pullWorkout };
export const USER = "u-api";
export const COOKIE = "rack_session=sess-api";
const API = "https://api.hevyapp.com/v1";

export const TABLES = ["changes", "events", "progress_state", "managed_routines", "exercise_equipment", "equipment", "welcome_cache", "sessions", "users"];

/** Clean slate: one user with a live session and no gym. */
export async function seedApi(opts: { unit?: "kg" | "lbs" } = {}) {
  for (const t of TABLES) await env.DB.prepare(`DELETE FROM ${t}`).run();
  await seedUser({ id: USER, access: "acc", refresh: "ref", expiresAt: Date.now() + 3_600_000 });
  if (opts.unit) await env.DB.prepare("UPDATE users SET weight_unit = ? WHERE hevy_user_id = ?").bind(opts.unit, USER).run();
  await env.DB.prepare("INSERT INTO sessions (id, hevy_user_id, expires_at) VALUES ('sess-api', ?, ?)").bind(USER, Date.now() + 3_600_000).run();
}

export async function otherUser(id = "u-other") {
  await seedUser({ id, access: "a", refresh: "r", expiresAt: Date.now() + 3_600_000 });
  await env.DB.prepare("INSERT INTO sessions (id, hevy_user_id, expires_at) VALUES ('sess-other', ?, ?)").bind(id, Date.now() + 3_600_000).run();
  return "rack_session=sess-other";
}

export function req(path: string, init: { method?: string; body?: unknown; cookie?: string | null } = {}) {
  const headers: Record<string, string> = {};
  if (init.cookie !== null) headers.cookie = init.cookie ?? COOKIE;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return SELF.fetch(`https://example.com${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

export function stored(prev: HevyRoutine, body: PutRoutineBody): HevyRoutine {
  return {
    ...prev,
    exercises: body.routine.exercises.map((ex, i) => ({
      ...prev.exercises[i],
      notes: null,
      pinned_notes: ex.pinned_notes.map((n, k) => ({ id: `n${i}-${k}`, content: n.content, created_at: "" })),
      sets: ex.sets.map((s, k) => ({ index: k, ...s })),
    })),
  };
}

const TEMPLATES: Record<string, Partial<HevyExerciseTemplate>> = {
  "TPL-LAT": { title: "Lat Pulldown", equipment: "machine" },
  "TPL-ROW": { title: "Seated Row", equipment: "machine" },
  "TPL-FACE": { title: "Face Pull", equipment: "machine" },
  "TPL-HAM": { title: "Hammer Curl", equipment: "dumbbell" },
};
const HISTORY_KG: Record<string, number[]> = {
  "TPL-LAT": [45, 52, 59, 66],
  "TPL-ROW": [45, 52, 60],
  "TPL-FACE": [20, 25, 30],
  "TPL-HAM": [10, 12, 14],
};

/** Stateful fake Hevy: routines, workouts, templates, history. Records every call. */
export function fakeHevyWorld(opts: { routines?: HevyRoutine[]; workouts?: HevyWorkout[]; failGet?: number; tokenStatus?: number } = {}) {
  const routines = new Map((opts.routines ?? [pullRoutine()]).map((r) => [r.id, r]));
  const workouts = opts.workouts ?? [pullWorkout()];
  const h = stubFetch((c) => {
    const u = new URL(c.url);
    const path = u.pathname.replace("/v1", "");
    if (opts.tokenStatus && c.url.includes("/api/token")) return json({}, opts.tokenStatus);
    if (opts.failGet && c.method === "GET") return json({}, opts.failGet);
    if (c.method === "GET" && path === "/routines") return json({ page: 1, page_count: 1, routines: [...routines.values()] });
    if (c.method === "GET" && path === "/workouts") return json({ page: 1, page_count: 1, workouts });
    const rm = path.match(/^\/routines\/(.+)$/);
    if (rm) {
      const r = routines.get(rm[1]);
      if (!r) return json({}, 404);
      if (c.method === "GET") return json({ routine: r });
      if (c.method === "PUT") {
        const next = stored(r, JSON.parse(c.body) as PutRoutineBody);
        routines.set(r.id, next);
        return json({ routine: next });
      }
    }
    const tm = path.match(/^\/exercise_templates\/(.+)$/);
    if (tm && TEMPLATES[tm[1]]) return json({ id: tm[1], type: "weight_reps", ...TEMPLATES[tm[1]] });
    if (tm && tm[1].startsWith("TPL-N")) return json({ id: tm[1], type: "weight_reps", title: `Ex ${tm[1]}`, equipment: "machine" });
    if (tm && tm[1] === "TPL-GONE") return json({}, 404);
    const hm = path.match(/^\/exercise_history\/(.+)$/);
    if (hm) {
      const rows: HevyHistoryEntry[] = (HISTORY_KG[hm[1]] ?? (hm[1].startsWith("TPL-N") ? [20, 30, 40] : [])).map((kg) => ({
        workout_id: "x", workout_title: "x", workout_start_time: "", workout_end_time: "", exercise_template_id: hm[1],
        weight_kg: kg, reps: 10, distance_meters: null, duration_seconds: null, rpe: null, custom_metric: null, set_type: "normal",
      }));
      return json({ exercise_history: rows });
    }
    return json({}, 404);
  });
  return { ...h, routines };
}

export const puts = <T extends { method: string }>(calls: T[]): T[] => calls.filter((c) => c.method === "PUT");
export const getsOf = (calls: { method: string; url: string }[], part: string) => calls.filter((c) => c.method === "GET" && c.url.includes(part));
