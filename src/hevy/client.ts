import type { Env } from "../env";
import { getAccessToken } from "../auth/tokens";
import type {
  HevyExerciseTemplate,
  HevyHistoryEntry,
  HevyRoutine,
  HevyUserInfo,
  HevyWorkout,
  PutRoutineBody,
} from "./types";

const API = "https://api.hevyapp.com";
const TIMEOUT_MS = 10_000;
const MAX_PAGES = 50;

export class RateLimitedError extends Error {
  constructor(public retryAfterSeconds: number | null) {
    super("Hevy rate limit hit");
    this.name = "RateLimitedError";
  }
}

/** Carries the status only: response bodies and tokens never go into errors or logs. */
export class HevyApiError extends Error {
  constructor(public status: number) {
    super(`Hevy API returned ${status}`);
    this.name = "HevyApiError";
  }
}

/** Used by the OAuth callback, before the user row exists. */
export async function getUserInfoWithToken(accessToken: string): Promise<HevyUserInfo> {
  const res = await fetch(`${API}/v1/user/info`, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new HevyApiError(res.status);
  return ((await res.json()) as { data: HevyUserInfo }).data;
}

export class HevyClient {
  constructor(
    private env: Env,
    private userId: string,
  ) {}

  private async request<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    let token = await getAccessToken(this.env, this.userId);
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(API + path, {
        method: init.method ?? "GET",
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 429) {
        const ra = Number(res.headers.get("retry-after"));
        throw new RateLimitedError(Number.isFinite(ra) && ra > 0 ? ra : null);
      }
      if (res.status === 401 && attempt === 0) {
        token = await getAccessToken(this.env, this.userId, token);
        continue;
      }
      if (!res.ok) throw new HevyApiError(res.status);
      return (await res.json()) as T;
    }
  }

  async getRoutine(id: string): Promise<HevyRoutine> {
    return (await this.request<{ routine: HevyRoutine }>(`/v1/routines/${encodeURIComponent(id)}`)).routine;
  }

  async putRoutine(id: string, body: PutRoutineBody): Promise<HevyRoutine> {
    return (await this.request<{ routine: HevyRoutine }>(`/v1/routines/${encodeURIComponent(id)}`, { method: "PUT", body }))
      .routine;
  }

  /** All routines, following pagination (max page size is 10). */
  async getRoutines(): Promise<HevyRoutine[]> {
    const out: HevyRoutine[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await this.request<{ page_count: number; routines: HevyRoutine[] }>(
        `/v1/routines?page=${page}&pageSize=10`,
      );
      const items = Array.isArray(r.routines) ? r.routines : [];
      out.push(...items);
      if (items.length === 0 || !(Number(r.page_count) > page)) break;
    }
    return out;
  }

  getWorkout(id: string): Promise<HevyWorkout> {
    return this.request<HevyWorkout>(`/v1/workouts/${encodeURIComponent(id)}`);
  }

  getWorkouts(page: number): Promise<{ page: number; page_count: number; workouts: HevyWorkout[] }> {
    return this.request(`/v1/workouts?page=${page}&pageSize=10`);
  }

  getExerciseTemplate(id: string): Promise<HevyExerciseTemplate> {
    return this.request<HevyExerciseTemplate>(`/v1/exercise_templates/${encodeURIComponent(id)}`);
  }

  async getExerciseHistory(templateId: string, startDate: string): Promise<HevyHistoryEntry[]> {
    const q = new URLSearchParams({ start_date: startDate });
    return (
      await this.request<{ exercise_history: HevyHistoryEntry[] }>(
        `/v1/exercise_history/${encodeURIComponent(templateId)}?${q}`,
      )
    ).exercise_history;
  }
}
