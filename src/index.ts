import { Hono } from "hono";
import type { Env } from "./env";
import { oauth } from "./auth/oauth";

const app = new Hono<{ Bindings: Env }>();

app.route("/oauth", oauth);

app.get("/healthz", (c) => c.text("ok"));

export default app;
