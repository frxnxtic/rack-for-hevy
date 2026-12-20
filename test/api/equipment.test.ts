import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { USER, otherUser, req, seedApi } from "./setup";

beforeEach(() => seedApi());

const stack = { kind: { type: "machineStack", weights: [10000, 20000, 30000] } };

async function create(spec: unknown = stack, name = "Cable") {
  const res = await req("/api/equipment", { method: "POST", body: { name, spec } });
  return { res, body: (await res.json()) as any };
}

describe("equipment CRUD", () => {
  it("creates, lists, updates and deletes", async () => {
    const { res, body } = await create();
    expect(res.status).toBe(201);
    expect(body).toMatchObject({ name: "Cable", spec: stack, exercises: [] });
    const id = body.id as string;

    let list = (await (await req("/api/equipment")).json()) as any;
    expect(list.equipment.map((e: any) => e.id)).toEqual([id]);

    const put = await req(`/api/equipment/${id}`, { method: "PUT", body: { name: "Cable 2", spec: { kind: { type: "fixed", weights: [5000] } } } });
    expect(put.status).toBe(200);
    list = (await (await req("/api/equipment")).json()) as any;
    expect(list.equipment[0]).toMatchObject({ name: "Cable 2", spec: { kind: { type: "fixed", weights: [5000] } } });

    expect((await req(`/api/equipment/${id}`, { method: "DELETE" })).status).toBe(204);
    list = (await (await req("/api/equipment")).json()) as any;
    expect(list.equipment).toEqual([]);
  });

  it("maps an exercise to equipment, lists it, and deleting equipment drops the mapping", async () => {
    const { body } = await create();
    const m = await req("/api/exercise-equipment/TPL-LAT", { method: "PUT", body: { equipmentId: body.id, title: "Lat Pulldown" } });
    expect(m.status).toBe(204);
    const list = (await (await req("/api/equipment")).json()) as any;
    expect(list.equipment[0].exercises).toEqual([{ templateId: "TPL-LAT", title: "Lat Pulldown" }]);
    // Re-pointing keeps the stored title when none is sent.
    const other = (await create({ kind: { type: "fixed", weights: [1000] } }, "Other")).body;
    await req("/api/exercise-equipment/TPL-LAT", { method: "PUT", body: { equipmentId: other.id } });
    const list2 = (await (await req("/api/equipment")).json()) as any;
    expect(list2.equipment.find((e: any) => e.id === other.id).exercises).toEqual([{ templateId: "TPL-LAT", title: "Lat Pulldown" }]);

    await req(`/api/equipment/${other.id}`, { method: "DELETE" });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM exercise_equipment WHERE hevy_user_id = ?").bind(USER).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("another user's equipment is 404 for update, delete and mapping", async () => {
    const { body } = await create();
    const cookie = await otherUser();
    expect((await req(`/api/equipment/${body.id}`, { method: "PUT", cookie, body: { name: "x", spec: stack } })).status).toBe(404);
    expect((await req(`/api/equipment/${body.id}`, { method: "DELETE", cookie })).status).toBe(404);
    expect((await req("/api/exercise-equipment/T", { method: "PUT", cookie, body: { equipmentId: body.id } })).status).toBe(404);
    expect((await req("/api/equipment", { cookie }).then((r) => r.json())) as any).toEqual({ equipment: [] });
    expect((await req("/api/equipment/nope", { method: "PUT", body: { name: "x", spec: stack } })).status).toBe(404);
  });
});

describe("spec validation", () => {
  const bad: [string, unknown][] = [
    ["unknown kind", { kind: { type: "spaceship", weights: [1] } }],
    ["no kind", {}],
    ["zero weight", { kind: { type: "fixed", weights: [0] } }],
    ["negative weight", { kind: { type: "fixed", weights: [-5] } }],
    ["fractional grams", { kind: { type: "dumbbells", weights: [1500.5] } }],
    ["too heavy", { kind: { type: "machineStack", weights: [500001] } }],
    ["string weight", { kind: { type: "fixed", weights: ["10"] } }],
    ["201 weights", { kind: { type: "fixed", weights: Array.from({ length: 201 }, (_, i) => i + 1) } }],
    ["weights not array", { kind: { type: "fixed", weights: 5 } }],
    ["pairs 21", { kind: { type: "barbell", bar: 20000, plates: [{ weight: 5000, pairs: 21 }] } }],
    ["negative pairs", { kind: { type: "barbell", bar: 20000, plates: [{ weight: 5000, pairs: -1 }] } }],
    ["fractional pairs", { kind: { type: "barbell", bar: 20000, plates: [{ weight: 5000, pairs: 1.5 }] } }],
    ["bar 0", { kind: { type: "barbell", bar: 0, plates: [] } }],
    ["plateLoaded without perSide", { kind: { type: "plateLoaded", base: 0, plates: [] } }],
    ["bad addOn", { kind: { type: "machineStack", weights: [1000], addOn: 0 } }],
    ["combinatorial explosion", { kind: { type: "barbell", bar: 20000, plates: Array.from({ length: 20 }, (_, i) => ({ weight: 1000 + i * 7, pairs: 20 })) } }],
    ["more than 30 plate kinds", { kind: { type: "barbell", bar: 20000, plates: Array.from({ length: 31 }, () => ({ weight: 1000, pairs: 1 })) } }],
  ];
  for (const [name, spec] of bad) {
    it(`rejects ${name}`, async () => {
      const res = await req("/api/equipment", { method: "POST", body: { name: "x", spec } });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_spec", detail: expect.any(String) });
    });
  }

  it("rejects plate sets whose validation alone would be expensive (step cap)", async () => {
    const plates = [1, 21, 441].map((weight) => ({ weight, pairs: 20 })).concat(Array.from({ length: 27 }, () => ({ weight: 1, pairs: 20 })));
    const res = await req("/api/equipment", { method: "POST", body: { name: "x", spec: { kind: { type: "barbell", bar: 20000, plates } } } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_spec", detail: "too_many_plate_combinations" });
  });

  it("accepts all six kinds and strips unknown fields", async () => {
    const good = [
      { kind: { type: "machineStack", weights: [1000, 2000], addOn: 500 } },
      { kind: { type: "dumbbells", weights: [2000] } },
      { kind: { type: "fixed", weights: [] } },
      { kind: { type: "barbell", bar: 20000, plates: [{ weight: 25000, pairs: 4 }] } },
      { kind: { type: "plateLoaded", base: 0, plates: [{ weight: 25000, pairs: 20 }], perSide: true } },
      { kind: { type: "bodyweight", addOns: [2500] } },
    ];
    for (const spec of good) expect((await create(spec)).res.status).toBe(201);
    // The guessed default barbell (7 plate sizes x 4 pairs) must stay editable.
    const kg = [25, 20, 15, 10, 5, 2.5, 1.25].map((k) => ({ weight: k * 1000, pairs: 4 }));
    expect((await create({ kind: { type: "barbell", bar: 20000, plates: kg } })).res.status).toBe(201);
    const { body } = await create({ kind: { type: "fixed", weights: [1000], evil: 1 }, extra: true });
    expect(body.spec).toEqual({ kind: { type: "fixed", weights: [1000] } });
  });

  it("rejects a missing or oversized name and a bad PUT spec", async () => {
    expect((await req("/api/equipment", { method: "POST", body: { spec: stack } })).status).toBe(400);
    expect((await req("/api/equipment", { method: "POST", body: { name: "x".repeat(101), spec: stack } })).status).toBe(400);
    const { body } = await create();
    const res = await req(`/api/equipment/${body.id}`, { method: "PUT", body: { name: "ok", spec: { kind: { type: "fixed", weights: [0] } } } });
    expect(res.status).toBe(400);
  });
});
