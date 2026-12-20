import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { USER, fakeHevyWorld, otherUser, pullRoutine, req, seedApi, TABLES } from "./setup";

let restore: (() => void) | undefined;
beforeEach(() => seedApi());
afterEach(() => {
  restore?.();
  restore = undefined;
});

const item = (position: number, to = 59000) => ({
  position, templateId: "TPL-LAT", title: "Lat Pulldown", reason: { kind: "increaseWeight", from: 52000, to },
  before: { weightGrams: 52000, range: { lower: 8, upper: 12 }, rackNote: null },
  after: { weightGrams: to, range: { lower: 8, upper: 12 }, rackNote: "Rack · x" },
  targets: [8, 8, 8], stateBefore: { missStreak: 0, rangeExtended: false }, stateAfter: { missStreak: 0, rangeExtended: false },
});

async function card(id: string, at: number, opts: { routine?: string; applied?: boolean; undone?: boolean; items?: unknown[]; user?: string } = {}) {
  await env.DB.prepare(
    "INSERT INTO changes (id, hevy_user_id, routine_id, workout_id, created_at, items_json, undone_at, applied_at) VALUES (?,?,?,?,?,?,?,?)",
  )
    .bind(id, opts.user ?? USER, opts.routine ?? "r1", `w-${id}`, at, JSON.stringify(opts.items ?? [item(0)]), opts.undone ? at + 1 : null, opts.applied === false ? null : at + 1)
    .run();
}

describe("GET /api/changes", () => {
  it("returns only applied cards, newest first, with the routine title", async () => {
    await env.DB.prepare("INSERT INTO managed_routines (hevy_user_id, routine_id, enabled, title) VALUES (?, 'r1', 1, 'Pull Day')").bind(USER).run();
    await card("a", 1000);
    await card("b", 2000);
    await card("pending", 3000, { applied: false });
    await card("foreign", 4000, { user: "someone" });
    const body = (await (await req("/api/changes")).json()) as any;
    expect(body.changes.map((c: any) => c.id)).toEqual(["b", "a"]);
    expect(body.nextCursor).toBeNull();
    expect(body.changes[0]).toMatchObject({ routineId: "r1", routineTitle: "Pull Day", workoutId: "w-b", createdAt: 2000, undoneAt: null });
    expect(body.changes[0].items[0]).toMatchObject({ position: 0, title: "Lat Pulldown", reason: { kind: "increaseWeight" } });
  });

  it("pages by 20 with a created_at+id cursor, stable across equal timestamps", async () => {
    for (let i = 0; i < 25; i++) await card(`c${String(i).padStart(2, "0")}`, 1000 + Math.floor(i / 2), { routine: `r${i}` });
    const p1 = (await (await req("/api/changes")).json()) as any;
    expect(p1.changes).toHaveLength(20);
    expect(p1.nextCursor).toEqual(expect.any(String));
    const p2 = (await (await req(`/api/changes?cursor=${encodeURIComponent(p1.nextCursor)}`)).json()) as any;
    expect(p2.changes).toHaveLength(5);
    expect(p2.nextCursor).toBeNull();
    const ids = [...p1.changes, ...p2.changes].map((c: any) => c.id);
    expect(new Set(ids).size).toBe(25);
    expect(ids).toEqual([...ids].sort().reverse());
    expect((await req("/api/changes?cursor=garbage")).status).toBe(400);
  });

  it("marks undone and superseded positions as not undoable", async () => {
    await card("old", 1000, { items: [item(0), item(1)] });
    await card("new", 2000, { items: [item(0, 66000)] }); // supersedes position 0 of "old"
    await card("gone", 500, { undone: true });
    await card("other", 1500, { routine: "r2" });
    const body = (await (await req("/api/changes")).json()) as any;
    const by = Object.fromEntries(body.changes.map((c: any) => [c.id, c]));
    expect(by.new.undoable).toBe(true);
    expect(by.old.undoable).toBe(true); // position 1 is still undoable
    expect(by.old.items.map((i: any) => [i.position, i.undoable])).toEqual([[0, false], [1, true]]);
    expect(by.old.items[0].supersededAt).toBe(2000);
    expect(by.old.items[1].supersededAt).toBeNull();
    expect(by.gone.undoable).toBe(false);
    expect(by.gone.items[0].undoable).toBe(false);
    expect(by.other.undoable).toBe(true);
  });

  it("an undone later card does not supersede", async () => {
    await card("old", 1000);
    await card("new", 2000, { undone: true });
    const body = (await (await req("/api/changes")).json()) as any;
    expect(body.changes.find((c: any) => c.id === "old").undoable).toBe(true);
  });

  it("undo of another user's card is 404", async () => {
    await card("x", 1000);
    const cookie = await otherUser();
    expect((await req("/api/changes/x/undo", { method: "POST", cookie })).status).toBe(404);
  });
});

describe("POST /api/disconnect", () => {
  it("removes every row of the user, clears the cookie, answers 204", async () => {
    const h = fakeHevyWorld({ routines: [pullRoutine()] });
    restore = h.restore;
    await req("/api/welcome");
    await req("/api/welcome/turn-on", { method: "POST", body: { routineIds: ["r-pull-1"], defaultRangeFor: [] } });
    await env.DB.prepare("INSERT INTO events (workout_id, hevy_user_id, status, attempts, received_at) VALUES ('w', ?, 'done', 0, 1)").bind(USER).run();
    await env.DB.prepare("INSERT OR REPLACE INTO welcome_cache (hevy_user_id, template_id, title, equipment, weights_json, fetched_at) VALUES (?, 'T', 't', 'machine', '[]', 1)").bind(USER).run();
    const keep = await otherUser();
    expect(keep).toBeTruthy();

    const res = await req("/api/disconnect", { method: "POST" });
    expect(res.status).toBe(204);
    expect(res.headers.get("set-cookie") ?? "").toContain("rack_session=;");
    for (const t of TABLES) {
      const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE hevy_user_id = ?`).bind(USER).first<{ n: number }>();
      expect(n!.n, t).toBe(0);
    }
    const others = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE hevy_user_id = 'u-other'").first<{ n: number }>();
    expect(others!.n).toBe(1);
    expect((await req("/api/me")).status).toBe(401);
  });
});
