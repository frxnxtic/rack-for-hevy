import { expect, it } from "vitest";

it("plain unit tests run outside the Worker env", () => {
  expect(typeof (globalThis as any).WebSocketPair).toBe("undefined");
});
