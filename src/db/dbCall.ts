/** A D1 failure: always transient (retry later). */
export class DbError extends Error {
  constructor() {
    super("D1 operation failed");
    this.name = "DbError";
  }
}

/** Wraps a D1 call so its failure is classified as transient. */
export async function db<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch {
    throw new DbError();
  }
}
