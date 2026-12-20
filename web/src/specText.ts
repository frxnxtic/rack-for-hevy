import type { EquipmentKind, EquipmentSpec } from "../../src/core/equipment";
import type { Unit } from "./api";
import { toUnit } from "./format";

export const KIND_LABEL: Record<EquipmentKind["type"], string> = {
  machineStack: "Weight stack",
  dumbbells: "Dumbbells",
  fixed: "Fixed weights",
  barbell: "Barbell + plates",
  plateLoaded: "Plate-loaded machine",
  bodyweight: "Bodyweight",
};

const u = (unit: Unit) => (unit === "kg" ? "kg" : "lb");

function range(ws: number[], unit: Unit): string {
  if (ws.length === 0) return "no weights";
  const v = [...ws].sort((a, b) => a - b).map((g) => toUnit(g, unit));
  if (v.length <= 4) return `${v.join(", ")} ${u(unit)}`;
  return `${v[0]}–${v[v.length - 1]} ${u(unit)} · ${v.length} steps`;
}

export function describeSpec(spec: EquipmentSpec, unit: Unit): string {
  const k = spec.kind;
  switch (k.type) {
    case "machineStack": return `${KIND_LABEL[k.type]} · ${range(k.weights, unit)}${k.addOn ? ` · +${toUnit(k.addOn, unit)} add-on` : ""}`;
    case "dumbbells":
    case "fixed": return `${KIND_LABEL[k.type]} · ${range(k.weights, unit)}`;
    case "barbell": return `Bar ${toUnit(k.bar, unit)} ${u(unit)} · ${k.plates.length} plate sizes`;
    case "plateLoaded": return `Base ${toUnit(k.base, unit)} ${u(unit)} · ${k.plates.length} plate sizes${k.perSide ? " · per side" : ""}`;
    case "bodyweight": return k.addOns.length ? `Bodyweight · add-ons ${range(k.addOns, unit)}` : "Bodyweight";
  }
}
