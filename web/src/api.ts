import type { ExerciseChange } from "../../src/core/hevyMap";
import type { EquipmentSpec } from "../../src/core/equipment";

export type Unit = "kg" | "lbs";
export type GymItem = { id: string; name: string; spec: EquipmentSpec; templateIds: string[]; exercises: { templateId: string; title: string }[] };
export type Unmanaged = {
  position: number; templateId: string; title: string;
  why: "noEquipment" | "noRange" | "noWeight";
  changeWithDefaultRange: ExerciseChange | null;
};
export type WelcomeRoutine = {
  id: string; title: string; enabledByDefault: boolean;
  latestWorkout: { id: string; startTime: string } | null;
  alreadyApplied: boolean; changes: ExerciseChange[]; unmanaged: Unmanaged[];
};
export type Welcome =
  | { status: "reading"; done: number; total: number }
  | { status: "ready"; weightUnit: Unit; equipment: GymItem[]; routines: WelcomeRoutine[] };
export type TurnOnStatus = "applied" | "unchanged" | "no_workout" | "skipped" | "retry" | "failed";
export type TurnOnResult = { routineId: string; title: string; status: TurnOnStatus; changes: ExerciseChange[] };
/** Times are epoch milliseconds, as the server stores them. */
export type FeedItem = ExerciseChange & { undoable: boolean; supersededAt: number | null };
export type Card = {
  id: string; routineId: string; routineTitle: string | null; workoutId: string;
  createdAt: number; undoneAt: number | null; undoable: boolean; items: FeedItem[];
};
export type RoutineRow = { id: string; title: string; enabled: boolean; unmanagedCount: number };

export class ApiError extends Error {
  constructor(public status: number, public code: string, public detail?: string) { super(code); }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "offline");
  }
  if (res.status === 401) {
    if (!location.pathname.startsWith("/app")) throw new ApiError(401, "unauthorized");
    location.assign("/?signedOut=1");
    throw new ApiError(401, "unauthorized");
  }
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? "failed", data.detail);
  return data as T;
}

export const api = {
  me: () => call<{ username: string; weightUnit: Unit }>("GET", "/api/me"),
  welcome: () => call<Welcome>("GET", "/api/welcome"),
  turnOn: (body: { routineIds: string[]; defaultRangeFor?: { routineId: string; position: number }[]; settled?: string[] }) =>
    call<{ results: TurnOnResult[] }>("POST", "/api/welcome/turn-on", body),
  routines: () => call<{ routines: RoutineRow[] }>("GET", "/api/routines"),
  setRoutine: (routineId: string, enabled: boolean) => call<RoutineRow>("PUT", "/api/routines", { routineId, enabled }),
  equipment: () => call<{ equipment: GymItem[] }>("GET", "/api/equipment"),
  addEquipment: (name: string, spec: EquipmentSpec) => call<GymItem>("POST", "/api/equipment", { name, spec }),
  saveEquipment: (id: string, name: string, spec: EquipmentSpec) => call<GymItem>("PUT", `/api/equipment/${encodeURIComponent(id)}`, { name, spec }),
  deleteEquipment: (id: string) => call<void>("DELETE", `/api/equipment/${encodeURIComponent(id)}`),
  mapExercise: (templateId: string, equipmentId: string, title?: string) =>
    call<void>("PUT", `/api/exercise-equipment/${encodeURIComponent(templateId)}`, { equipmentId, title }),
  changes: (cursor?: string | null) => call<{ changes: Card[]; nextCursor: string | null }>("GET", `/api/changes${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
  undo: (id: string) => call<{ restored: number; skipped: { position: number; reason: "manual" | "superseded" }[] }>("POST", `/api/changes/${encodeURIComponent(id)}/undo`),
  disconnect: () => call<void>("POST", "/api/disconnect"),
};

export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    switch (e.code) {
      case "offline": return "You look offline. Check the connection and try again.";
      case "try_again": return "Hevy or our database is busy right now. Try again in a minute.";
      case "routine_gone": return "That routine no longer exists in Hevy, so there is nothing to restore.";
      case "not_undoable": return "This change was already undone or replaced by a newer one.";
      case "invalid_spec": return `Those weights don't add up (${e.detail ?? "invalid"}). Check the numbers.`;
      case "not_found": return "Not found. It may have been removed.";
    }
  }
  return "Something went wrong on our side. Try again.";
}
