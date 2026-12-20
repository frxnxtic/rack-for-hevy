import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { processWorkout, computeChanges, computeCtx } from "../../src/jobs/processWorkout";
import type { EquipmentSpec } from "../../src/core/equipment";
import type { ExerciseChange } from "../../src/core/hevyMap";
import type { PutRoutineBody } from "../../src/hevy/types";
import { undoChange } from "../../src/jobs/undo";
import { json } from "../helpers";
import { USER, fakeHevy, puts, routine, seedWorld, workout } from "./setup";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

const ROW_STACK = [40, 46, 52, 58, 66, 72, 79];

/** Routine and workout where the user set 86 kg by hand and lifted 86 x 8 on every set. */
function world86(weight = 86, reps = 8) {
  const r = routine();
  const w = workout();
  for (const s of r.exercises[0].sets) s.weight_kg = weight;
  for (const s of w.exercises[0].sets) {
    s.weight_kg = weight;
    s.reps = reps;
  }
  return { r, w };
}

const specRow = async () =>
  JSON.parse((await env.DB.prepare("SELECT spec_json FROM equipment WHERE id = 'eq-stack'").first<{ spec_json: string }>())!.spec_json) as EquipmentSpec;

describe("learning a logged weight the gym guess did not know", () => {
  it("keeps 86 kg, writes 86 into the gym and says it truthfully", async () => {
    await seedWorld({ stackKg: ROW_STACK });
    const { r, w } = world86();
    const h = fakeHevy(w, r);
    restore = h.restore;

    expect(await processWorkout(env, USER, "w-pull-1")).toBe("applied");

    const body = JSON.parse(puts(h.calls)[0].body) as PutRoutineBody;
    expect(body.routine.exercises[0].sets.map((s) => s.weight_kg)).toEqual([86, 86, 86]);
    const note = body.routine.exercises[0].pinned_notes[0].content;
    expect(note).not.toContain("79");
    const spec = await specRow();
    expect(spec.kind.type === "machineStack" && spec.kind.weights).toEqual([...ROW_STACK, 86].map((k) => k * 1000));
    const card = await env.DB.prepare("SELECT items_json FROM changes WHERE hevy_user_id = ?").bind(USER).first<{ items_json: string }>();
    const items = JSON.parse(card!.items_json) as ExerciseChange[];
    expect(items[0].reason.kind).toBe("raiseTargets");
    expect(items[0].after.weightGrams).toBe(86000);
  });

  it("learns 45 into a short stack (the reverse-fly case)", async () => {
    await seedWorld({ stackKg: [32, 38] });
    const { r, w } = world86(45, 10);
    restore = fakeHevy(w, r).restore;
    await processWorkout(env, USER, "w-pull-1");
    const spec = await specRow();
    expect(spec.kind.type === "machineStack" && spec.kind.weights).toEqual([32000, 38000, 45000]);
  });

  it("does not touch the gym when the weight is already reachable", async () => {
    await seedWorld({ stackKg: ROW_STACK });
    const before = (await env.DB.prepare("SELECT spec_json FROM equipment WHERE id = 'eq-stack'").first<{ spec_json: string }>())!.spec_json;
    const { r, w } = world86(79, 8);
    restore = fakeHevy(w, r).restore;
    await processWorkout(env, USER, "w-pull-1");
    expect((await env.DB.prepare("SELECT spec_json FROM equipment WHERE id = 'eq-stack'").first<{ spec_json: string }>())!.spec_json).toBe(before);
  });

  it("plate-loaded: spec is unchanged and the logged weight is kept", async () => {
    await seedWorld();
    const plate: EquipmentSpec = { kind: { type: "plateLoaded", base: 0, plates: [{ weight: 20000, pairs: 2 }, { weight: 10000, pairs: 2 }], perSide: true } };
    await env.DB.prepare("UPDATE equipment SET spec_json = ? WHERE id = 'eq-stack'").bind(JSON.stringify(plate)).run();
    const { r, w } = world86(51, 8); // 20+20+10 = 50 and 60 are the nearest loads
    restore = fakeHevy(w, r).restore;
    await processWorkout(env, USER, "w-pull-1");
    expect(await specRow()).toEqual(plate);
    const card = await env.DB.prepare("SELECT items_json FROM changes WHERE hevy_user_id = ?").bind(USER).first<{ items_json: string }>();
    const items = JSON.parse(card!.items_json) as ExerciseChange[];
    expect(items[0].after.weightGrams).toBe(51000);
  });

  it("preview computes the same changes as processing, without persisting", async () => {
    await seedWorld({ stackKg: ROW_STACK });
    const spec = (await env.DB.prepare("SELECT spec_json FROM equipment WHERE id = 'eq-stack'").first<{ spec_json: string }>())!.spec_json;
    const { r, w } = world86();
    const previewChanges = computeChanges(computeCtx("kg", new Map([["TPL-LAT", spec]]), new Map([["TPL-LAT", "eq-stack"]])), r, w, new Map());
    expect((await env.DB.prepare("SELECT spec_json FROM equipment WHERE id = 'eq-stack'").first<{ spec_json: string }>())!.spec_json).toBe(spec);

    restore = fakeHevy(w, r).restore;
    await processWorkout(env, USER, "w-pull-1");
    const card = await env.DB.prepare("SELECT items_json FROM changes WHERE hevy_user_id = ?").bind(USER).first<{ items_json: string }>();
    expect(JSON.parse(card!.items_json)).toEqual(JSON.parse(JSON.stringify(previewChanges)));
    expect(previewChanges[0].after.weightGrams).toBe(86000);
  });

  it("resume after a failed PUT merges into the CURRENT gym: the later edit and the learned weight both stay", async () => {
    await seedWorld({ stackKg: ROW_STACK });
    const { r, w } = world86();
    let putStatus = 504;
    const h = fakeHevy(w, r, (url, method) => (method === "PUT" && putStatus !== 200 ? json({}, putStatus) : null));
    restore = h.restore;
    await processWorkout(env, USER, "w-pull-1");
    expect((await specRow()).kind.type === "machineStack" && (await specRow()).kind).toMatchObject({ weights: ROW_STACK.map((k) => k * 1000) });

    const edited: EquipmentSpec = { kind: { type: "machineStack", weights: [...ROW_STACK, 100].map((k) => k * 1000) } };
    await env.DB.prepare("UPDATE equipment SET spec_json = ? WHERE id = 'eq-stack'").bind(JSON.stringify(edited)).run();
    putStatus = 200;
    expect(await processWorkout(env, USER, "w-pull-1")).toBe("applied");
    const spec = await specRow();
    expect(spec.kind.type === "machineStack" && spec.kind.weights).toEqual([...ROW_STACK, 86, 100].map((k) => k * 1000));
  });

  it("undo never touches the gym", async () => {
    await seedWorld({ stackKg: ROW_STACK });
    const { r, w } = world86();
    restore = fakeHevy(w, r).restore;
    await processWorkout(env, USER, "w-pull-1");
    const edited: EquipmentSpec = { kind: { type: "machineStack", weights: [10000, 20000] } };
    await env.DB.prepare("UPDATE equipment SET spec_json = ? WHERE id = 'eq-stack'").bind(JSON.stringify(edited)).run();
    const id = (await env.DB.prepare("SELECT id FROM changes WHERE hevy_user_id = ?").bind(USER).first<{ id: string }>())!.id;
    await undoChange(env, USER, id);
    expect(await specRow()).toEqual(edited);
  });

  it.each([8_600_000, 860_000])("a typo of %i g is not learned and not adopted: routine and gym stay", async (typo) => {
    await seedWorld({ stackKg: ROW_STACK });
    const before = (await env.DB.prepare("SELECT spec_json FROM equipment WHERE id = 'eq-stack'").first<{ spec_json: string }>())!.spec_json;
    const r = routine();
    for (const s of r.exercises[0].sets) s.weight_kg = 79;
    const w = workout();
    for (const s of w.exercises[0].sets) {
      s.weight_kg = typo / 1000;
      s.reps = 8;
    }
    const h = fakeHevy(w, r);
    restore = h.restore;
    await processWorkout(env, USER, "w-pull-1");
    expect(puts(h.calls)).toHaveLength(0);
    expect((await env.DB.prepare("SELECT spec_json FROM equipment WHERE id = 'eq-stack'").first<{ spec_json: string }>())!.spec_json).toBe(before);
  });

  it("two exercises on one equipment: the second sees the first's learned weight; spec written once with both", async () => {
    await seedWorld({ stackKg: ROW_STACK });
    await env.DB.prepare("INSERT INTO exercise_equipment (hevy_user_id, exercise_template_id, equipment_id) VALUES (?, 'TPL-LAT2', 'eq-stack')").bind(USER).run();
    const { r, w } = world86();
    const r2 = JSON.parse(JSON.stringify(r.exercises[0])) as typeof r.exercises[0];
    r2.exercise_template_id = "TPL-LAT2";
    const w2 = JSON.parse(JSON.stringify(w.exercises[0])) as typeof w.exercises[0];
    w2.exercise_template_id = "TPL-LAT2";
    r.exercises.push(r2);
    w.exercises.push(w2);
    restore = fakeHevy(w, r).restore;
    await processWorkout(env, USER, "w-pull-1");
    const spec = await specRow();
    expect(spec.kind.type === "machineStack" && spec.kind.weights).toEqual([...ROW_STACK, 86].map((k) => k * 1000));
    const card = await env.DB.prepare("SELECT items_json FROM changes WHERE hevy_user_id = ?").bind(USER).first<{ items_json: string }>();
    const items = JSON.parse(card!.items_json) as ExerciseChange[];
    expect(items.filter((c) => c.learned)).toHaveLength(1);
    expect(items.map((c) => c.after.weightGrams)).toEqual([86000, 86000]);
  });
});
