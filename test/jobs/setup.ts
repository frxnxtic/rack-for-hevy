import { env } from "cloudflare:test";
import routineFixture from "../fixtures/routine-pull.json";
import workoutFixture from "../fixtures/workout-pull.json";
import type { HevyRoutine, HevyWorkout } from "../../src/hevy/types";
import { json, seedUser, stubFetch } from "../helpers";

export const USER = "u-proc";
const API = "https://api.hevyapp.com/v1";

export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
export const routine = (): HevyRoutine => clone(routineFixture) as HevyRoutine;
export const workout = (): HevyWorkout => clone(workoutFixture) as HevyWorkout;

/** Clean slate: user with a fresh token, Pull Day managed, Lat Pulldown on a stack, one pending event. */
export async function seedWorld(opts: { stackKg?: number[]; enabled?: boolean; lastStart?: string | null; event?: boolean } = {}) {
  for (const t of ["changes", "events", "progress_state", "managed_routines", "exercise_equipment", "equipment", "users"]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await seedUser({ id: USER, access: "acc", refresh: "ref", expiresAt: Date.now() + 3_600_000 });
  const spec = { kind: { type: "machineStack", weights: (opts.stackKg ?? [45, 52, 59, 60, 66]).map((k) => k * 1000) } };
  await env.DB.batch([
    env.DB.prepare("INSERT INTO equipment (id, hevy_user_id, name, spec_json) VALUES ('eq-stack', ?, 'Cable stack', ?)").bind(
      USER,
      JSON.stringify(spec),
    ),
    env.DB.prepare("INSERT INTO exercise_equipment (hevy_user_id, exercise_template_id, equipment_id) VALUES (?, 'TPL-LAT', 'eq-stack')").bind(USER),
    env.DB.prepare("INSERT INTO managed_routines (hevy_user_id, routine_id, enabled, last_workout_start) VALUES (?, 'r-pull-1', ?, ?)").bind(
      USER,
      opts.enabled === false ? 0 : 1,
      opts.lastStart ?? null,
    ),
  ]);
  if (opts.event !== false) {
    await env.DB.prepare("INSERT INTO events (workout_id, hevy_user_id, status, attempts, received_at) VALUES ('w-pull-1', ?, 'pending', 0, ?)").bind(USER, Date.now()).run();
  }
}

/** Fake Hevy API answering the given workout and routine; records every call. */
export function fakeHevy(w: HevyWorkout, r: HevyRoutine, override?: (url: string, method: string) => Response | null) {
  return stubFetch((c) => {
    const o = override?.(c.url, c.method);
    if (o) return o;
    if (c.method === "GET" && c.url === `${API}/workouts/${w.id}`) return json(w);
    if (c.method === "GET" && c.url === `${API}/routines/${r.id}`) return json({ routine: r });
    if (c.method === "PUT" && c.url === `${API}/routines/${r.id}`) return json({ routine: r });
    return json({ error: "not found" }, 404);
  });
}

export const puts = <T extends { method: string }>(calls: T[]): T[] => calls.filter((c) => c.method === "PUT");
