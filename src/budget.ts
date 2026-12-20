import type { Env } from "./env";

/**
 * Ruling N: on the Workers free plan every fetch and every D1 query (a batch() counts once)
 * is a subrequest, at most 50 per invocation. Rack plans with 45; the last 5 are a reserve
 * for clean-up writes (lease release, settling an event) after the work budget ran out.
 */
export const SUBREQUEST_BUDGET = 45;
export const SUBREQUEST_HARD_LIMIT = 50;

/** The per-invocation budget would be exceeded: stop and let the caller resume later (transient). */
export class BudgetExhaustedError extends Error {
  constructor() {
    super("Subrequest budget exhausted");
    this.name = "BudgetExhaustedError";
  }
}

export class Budget {
  used = 0;
  constructor(
    public limit = SUBREQUEST_BUDGET,
    public hardLimit = SUBREQUEST_HARD_LIMIT,
  ) {}

  remaining(): number {
    return Math.max(0, this.limit - this.used);
  }

  /** Counts one subrequest; throws BudgetExhaustedError instead of going over the limit. */
  charge(reserve = false): void {
    if (this.used >= (reserve ? this.hardLimit : this.limit)) throw new BudgetExhaustedError();
    this.used++;
  }
}

const budgets = new WeakMap<object, { budget: Budget; reserve: Env }>();

/** The invocation's budget, if `env` came from withBudget(). */
export function budgetOf(env: Env): Budget | undefined {
  return budgets.get(env)?.budget;
}

/** Charges one fetch to the invocation's budget (no-op for an env without one). */
export function chargeFetch(env: Env): void {
  budgetOf(env)?.charge();
}

/** Same env, but its D1 calls may use the reserve: for clean-up that must run after exhaustion. */
export function reserveEnv(env: Env): Env {
  return budgets.get(env)?.reserve ?? env;
}

const METHODS = ["first", "run", "all", "raw"] as const;

/**
 * Patches `stmt` so each execution calls `onQuery` first; statements made by bind() are patched
 * too. The statement stays a real D1PreparedStatement, so batch() accepts it unchanged.
 */
function countStatement(stmt: D1PreparedStatement, onQuery: () => void): D1PreparedStatement {
  const s = stmt as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const m of METHODS) {
    const orig = s[m]!.bind(stmt);
    s[m] = (...a: unknown[]) => {
      try {
        onQuery();
      } catch (e) {
        return Promise.reject(e);
      }
      return orig(...a);
    };
  }
  const bind = s.bind!.bind(stmt);
  s.bind = (...a: unknown[]) => countStatement(bind(...a) as D1PreparedStatement, onQuery);
  return stmt;
}

/** A D1Database whose queries (each statement run, each batch) call `onQuery` first. */
export function countingD1(db: D1Database, onQuery: () => void): D1Database {
  return Object.create(db, {
    prepare: { value: (sql: string) => countStatement(db.prepare(sql), onQuery) },
    batch: {
      value: <T>(stmts: D1PreparedStatement[]) => {
        try {
          onQuery();
        } catch (e) {
          return Promise.reject(e);
        }
        return db.batch<T>(stmts);
      },
    },
    exec: {
      value: (sql: string) => {
        try {
          onQuery();
        } catch (e) {
          return Promise.reject(e);
        }
        return db.exec(sql);
      },
    },
  }) as D1Database;
}

/** A per-invocation view of `env` whose D1 queries and Hevy fetches are counted against `budget`. */
export function withBudget(env: Env, budget = new Budget()): Env {
  const make = (reserve: boolean): Env =>
    Object.create(env, { DB: { value: countingD1(env.DB, () => budget.charge(reserve)) } }) as Env;
  const main = make(false);
  const reserve = make(true);
  budgets.set(main, { budget, reserve });
  budgets.set(reserve, { budget, reserve });
  return main;
}
