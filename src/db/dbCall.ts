import { BudgetExhaustedError } from "../budget";

/** A D1 failure: always transient (retry later). */
export class DbError extends Error {
  constructor() {
    super("D1 operation failed");
    this.name = "DbError";
  }
}

/** Wraps a D1 call so its failure is classified as transient. The budget's own stop passes through. */
export async function db<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof BudgetExhaustedError) throw e;
    throw new DbError();
  }
}
