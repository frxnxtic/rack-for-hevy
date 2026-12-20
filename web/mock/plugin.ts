// Dev-only fake API for looking at the UI without Hevy. Never bundled.
import type { Plugin } from "vite";

const st = { missStreak: 0, rangeExtended: false };
const ch = (position: number, title: string, reason: any, bw: number, aw: number, range = [8, 12], arange = range, targets = [12, 12, 12], miss = 0) => ({
  position, templateId: `T${title}`, title, reason,
  before: { weightGrams: bw, range: { lower: range[0], upper: range[1] }, rackNote: null },
  after: { weightGrams: aw, range: { lower: arange[0], upper: arange[1] }, rackNote: null },
  targets, stateBefore: st, stateAfter: { ...st, missStreak: miss },
});

const equipment = [
  { id: "u:cable", name: "Cable stack", spec: { kind: { type: "machineStack", weights: [5, 10, 15, 20, 25, 30, 35, 40, 45, 52, 59, 66, 73, 80].map((k) => k * 1000) } }, templateIds: [], exercises: [{ templateId: "a", title: "Lat Pulldown" }, { templateId: "b", title: "Seated Cable Row" }, { templateId: "c", title: "Triceps Pushdown" }] },
  { id: "u:db", name: "Dumbbell rack", spec: { kind: { type: "dumbbells", weights: [2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22.5, 25, 27.5, 30].map((k) => k * 1000) } }, templateIds: [], exercises: [{ templateId: "d", title: "Incline Dumbbell Press" }, { templateId: "e", title: "Lateral Raise" }] },
  { id: "u:bar", name: "Barbell", spec: { kind: { type: "barbell", bar: 20000, plates: [{ weight: 1250, pairs: 2 }, { weight: 2500, pairs: 2 }, { weight: 5000, pairs: 2 }, { weight: 10000, pairs: 2 }, { weight: 20000, pairs: 4 }] } }, templateIds: [], exercises: [{ templateId: "f", title: "Bench Press (Barbell)" }] },
];

const pull = {
  id: "r1", title: "B · Pull", enabledByDefault: true, alreadyApplied: false,
  latestWorkout: { id: "w1", startTime: "2026-12-18T17:40:00Z" },
  changes: [
    ch(0, "Lat Pulldown", { kind: "increaseWeight", from: 52000, to: 59000 }, 52000, 59000, [8, 12], [8, 12], [8, 8, 8]),
    ch(1, "Seated Cable Row", { kind: "raiseTargets" }, 45000, 45000, [8, 12], [8, 12], [12, 11, 11]),
    ch(2, "Hammer Curl", { kind: "none" }, 14000, 14000, [10, 15], [10, 15], [12, 11, 10], 1),
  ],
  unmanaged: [
    { position: 3, templateId: "x", title: "Face Pull", why: "noRange", changeWithDefaultRange: ch(3, "Face Pull", { kind: "increaseWeight", from: 20000, to: 25000 }, 20000, 25000, [8, 12], [8, 12], [8, 8, 8]) },
    { position: 4, templateId: "y", title: "Dead Hang", why: "noWeight", changeWithDefaultRange: null },
  ],
};
const push = {
  id: "r2", title: "A · Push", enabledByDefault: true, alreadyApplied: false,
  latestWorkout: { id: "w2", startTime: "2026-12-16T18:05:00Z" },
  changes: [
    ch(0, "Bench Press (Barbell)", { kind: "increaseWeight", from: 70000, to: 72500 }, 70000, 72500, [6, 10], [6, 10], [6, 6, 6]),
    ch(1, "Incline Dumbbell Press", { kind: "extendRange", to: { lower: 8, upper: 14 } }, 22500, 22500, [8, 12], [8, 14], [12, 12, 12]),
    ch(2, "Triceps Pushdown", { kind: "deload", from: 30000, to: 25000 }, 30000, 25000, [10, 15], [10, 15], [10, 10, 10]),
  ],
  unmanaged: [{ position: 3, templateId: "z", title: "Pec Deck", why: "noEquipment", changeWithDefaultRange: null }],
};
const legs = { id: "r3", title: "C · Legs", enabledByDefault: true, alreadyApplied: false, latestWorkout: null, changes: [], unmanaged: [] };

let reads = 0;
let turnOns = 0;
let cards = [
  { id: "c1", routineId: "r1", routineTitle: "B · Pull", workoutId: "w9", createdAt: Date.parse("2026-12-20T09:12:00Z"), undoneAt: null, undoable: true, items: pull.changes.map((c) => ({ ...c, undoable: c.reason.kind !== "none", supersededAt: null })) },
  { id: "c0", routineId: "r2", routineTitle: "A · Push", workoutId: "w8", createdAt: Date.parse("2026-12-16T19:02:00Z"), undoneAt: null, undoable: false, items: push.changes.slice(0, 2).map((c) => ({ ...c, undoable: false, supersededAt: Date.parse("2026-12-19T19:00:00Z") })) },
];

export function mockApi(): Plugin {
  return {
    name: "rack-mock-api",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith("/api/") && !req.url?.startsWith("/oauth/")) return next();
        const send = (code: number, body?: unknown) => { res.statusCode = code; res.setHeader("content-type", "application/json"); res.end(body === undefined ? "" : JSON.stringify(body)); };
        const url = new URL(req.url, "http://x");
        await new Promise((r) => setTimeout(r, 350));
        if (url.pathname === "/oauth/start") { res.statusCode = 302; res.setHeader("location", "/app/welcome"); return res.end(); }
        if (url.pathname === "/api/me") return send(200, { username: "lifter", weightUnit: "kg" });
        if (url.pathname === "/api/welcome") {
          if (url.searchParams.has("reset")) reads = 0;
          if (reads < 2) { reads++; return send(200, { status: "reading", done: reads * 20, total: 45 }); }
          return send(200, { status: "ready", weightUnit: "kg", equipment, routines: [pull, push, legs] });
        }
        if (url.pathname === "/api/welcome/turn-on") {
          // The first Turn on fails one routine, so the done screen's "Try again" can be looked at.
          const first = turnOns++ === 0;
          return send(200, { results: [pull, push, legs].map((r) => ({ routineId: r.id, title: r.title, status: first && r.id === "r2" ? "failed" : r.latestWorkout ? "applied" : "no_workout", changes: first && r.id === "r2" ? [] : r.changes })) });
        }
        if (url.pathname === "/api/equipment") return send(200, { equipment });
        if (url.pathname === "/api/routines") return send(200, { routines: [{ id: "r1", title: "B · Pull", enabled: true, unmanagedCount: 2 }, { id: "r2", title: "A · Push", enabled: true, unmanagedCount: 1 }, { id: "r3", title: "C · Legs", enabled: false, unmanagedCount: 0 }] });
        if (url.pathname === "/api/changes") return send(200, { changes: cards, nextCursor: null });
        if (/^\/api\/changes\/[^/]+\/undo$/.test(url.pathname)) {
          cards = cards.map((c) => (url.pathname.includes(c.id) ? { ...c, undoneAt: Date.now(), undoable: false } : c));
          return send(200, { restored: 2, skipped: [{ position: 2, reason: "manual" }] });
        }
        if (req.method === "PUT" || req.method === "POST" || req.method === "DELETE") return send(req.method === "DELETE" ? 204 : 200, req.method === "DELETE" ? undefined : {});
        return send(404, { error: "not_found" });
      });
    },
  };
}
