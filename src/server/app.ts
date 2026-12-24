import express, { type NextFunction, type Request, type Response } from "express";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { Db } from "./db.js";
import { openDb } from "./db.js";
import { loadCatalog, searchRestaurants, seedIfEmpty, userLocation, getCatalog, publicRestaurant, publicDish } from "./catalog.js";
import { bearer, createEvalUser, issueMcpToken, login, revokeToken, signup, updateProfile, userFromToken } from "./auth.js";
import { addToCart, cancelOrder, clearCart, getCart, listOrders, trackOrder, updateCartItem, usualOrders } from "./commerce.js";
import { buildMcpServer } from "./mcp.js";
import { effectiveAllergens, effectiveDiet, checkDish } from "./guardrails.js";
import { AppError, type User } from "./types.js";
import { chatTurn, getConversation } from "./agent/genie.js";
import { config } from "./config.js";

declare global {
  namespace Express {
    interface Request { user?: User; db: Db }
  }
}

let dbPromise: Promise<Db> | null = null;
export function getDb(opts?: { memory?: boolean }) {
  dbPromise ??= (async () => {
    const db = await openDb(opts);
    await seedIfEmpty(db);
    await loadCatalog(db);
    return db;
  })();
  return dbPromise;
}

/** Tiny fixed-window rate limiter (per instance) for unauthenticated endpoints. */
function rateLimit(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip ?? "x";
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++h.n > max) return res.status(429).json({ error: { code: "RATE_LIMITED", message: "Too many requests" } });
    next();
  };
}

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).then((out) => { if (out !== undefined && !res.headersSent) res.json(out); }).catch(next);

async function requireUser(req: Request, res: Response, next: NextFunction) {
  const user = await userFromToken(req.db, bearer(req.headers.authorization));
  if (!user) {
    res.setHeader("WWW-Authenticate", 'Bearer realm="twiggy", error="invalid_token"');
    return res.status(401).json({ error: { code: "UNAUTHORIZED", message: "Missing or invalid bearer token. Get one from POST /api/eval/token or /api/auth/login." } });
  }
  req.user = user;
  next();
}

export function createApp(opts?: { memory?: boolean }) {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));
  app.use(async (req, _res, next) => { try { req.db = await getDb(opts); next(); } catch (e) { next(e); } });
  app.use((req, res, next) => {
    // CORS: the MCP endpoint and API are bearer-token only (no cookies), so a permissive origin is safe.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID");
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  });

  app.get("/api/health", (_req, res) => res.json({ ok: true, restaurants: getCatalog().restaurants.size, dishes: getCatalog().dishes.size, llm_configured: !!config.llm.apiKey, llm_model: config.llm.model }));

  // ---------- Auth ----------
  app.post("/api/eval/token", rateLimit(120, 60_000), wrap(async (req) => {
    const { token, user } = await createEvalUser(req.db, req.body ?? {});
    return { token, user_id: user.id, profile: { diet: user.diet, allergens: user.allergens, city: user.city, budget: user.budget } };
  }));
  app.post("/api/auth/signup", rateLimit(20, 60_000), wrap(async (req) => signup(req.db, req.body)));
  app.post("/api/auth/login", rateLimit(20, 60_000), wrap(async (req) => login(req.db, req.body)));
  app.post("/api/auth/logout", requireUser, wrap(async (req) => { await revokeToken(req.db, bearer(req.headers.authorization)!); return { ok: true }; }));
  app.get("/api/me", requireUser, wrap(async (req) => ({ user: req.user })));
  app.patch("/api/me", requireUser, wrap(async (req) => ({ user: await updateProfile(req.db, req.user!.id, req.body) })));
  app.post("/api/me/mcp-token", requireUser, wrap(async (req) => ({ token: await issueMcpToken(req.db, req.user!.id), mcp_url: "/mcp" })));

  // ---------- Commerce REST API (same functions as the MCP tools) ----------
  app.get("/api/restaurants", requireUser, wrap(async (req) => {
    const qp = req.query as Record<string, string | undefined>;
    const n = (v?: string) => (v === undefined || v === "" ? undefined : Number(v));
    const u = req.user!;
    return {
      results: searchRestaurants(
        { query: qp.q, cuisine: qp.cuisine, veg_only: qp.veg === "true", max_price: n(qp.max_price), min_rating: n(qp.min_rating), max_eta_minutes: n(qp.max_eta), min_spice: n(qp.min_spice), max_spice: n(qp.max_spice), include_closed: qp.include_closed === "true", limit: n(qp.limit) },
        { city: u.city, location: userLocation(u), diet: effectiveDiet(u), allergens: effectiveAllergens(u) },
      ),
    };
  }));
  app.get("/api/restaurants/:id/menu", requireUser, wrap(async (req) => {
    const r = getCatalog().restaurants.get(String(req.params.id).toUpperCase());
    if (!r) throw new AppError("RESTAURANT_NOT_FOUND", "No such restaurant", 404);
    const u = req.user!;
    return { restaurant: publicRestaurant(r), items: (getCatalog().dishesByRestaurant.get(r.id) ?? []).map((d) => ({ ...publicDish(d), allowed: checkDish(d, effectiveDiet(u), effectiveAllergens(u)).ok })) };
  }));
  app.get("/api/cart", requireUser, wrap(async (req) => getCart(req.db, req.user!)));
  app.post("/api/cart/items", requireUser, wrap(async (req) => addToCart(req.db, req.user!, z.object({ dish_id: z.string(), quantity: z.number().int().optional(), replace_cart: z.boolean().optional() }).parse(req.body))));
  app.patch("/api/cart/items/:dishId", requireUser, wrap(async (req) => updateCartItem(req.db, req.user!, { dish_id: String(req.params.dishId), quantity: z.number().int().parse(req.body?.quantity) })));
  app.delete("/api/cart", requireUser, wrap(async (req) => clearCart(req.db, req.user!)));
  app.get("/api/orders", requireUser, wrap(async (req) => ({ orders: await listOrders(req.db, req.user!, 20), usual: await usualOrders(req.db, req.user!) })));
  app.get("/api/orders/:id", requireUser, wrap(async (req) => trackOrder(req.db, req.user!, String(req.params.id))));
  app.post("/api/orders/:id/cancel", requireUser, wrap(async (req) => cancelOrder(req.db, req.user!, String(req.params.id), req.body?.reason)));

  // G3: live order status pushed over SSE (fetch-streamed so the token stays in a header, not the URL).
  app.get("/api/orders/:id/events", requireUser, async (req, res, next) => {
    try {
      const user = req.user!;
      const id = String(req.params.id);
      let last = await trackOrder(req.db, user, id);
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      send(last);
      const started = Date.now();
      const timer = setInterval(async () => {
        try {
          const o = await trackOrder(req.db, user, id);
          if (o.status !== last.status) send(o);
          last = o;
          if (o.status === "DELIVERED" || o.status === "CANCELLED" || Date.now() - started > 240_000) { clearInterval(timer); res.end(); }
          else res.write(": ping\n\n");
        } catch { clearInterval(timer); res.end(); }
      }, 1500);
      req.on("close", () => clearInterval(timer));
    } catch (e) { next(e); }
  });

  // ---------- Genie chat (streams agent events over SSE) ----------
  app.post("/api/chat", requireUser, async (req, res, next) => {
    try {
      const body = z.object({ message: z.string().min(1).max(2000), conversation_id: z.string().max(40).optional() }).parse(req.body);
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      const ac = new AbortController();
      res.on("close", () => { if (!res.writableEnded) ac.abort(); });
      await chatTurn(req.db, req.user!, body, (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`), ac.signal);
      res.end();
    } catch (e) {
      if (res.headersSent) { res.write(`data: ${JSON.stringify({ type: "error", message: e instanceof Error ? e.message : "error" })}\n\n`); res.end(); }
      else next(e);
    }
  });
  app.get("/api/chat/:id", requireUser, wrap(async (req) => getConversation(req.db, req.user!, String(req.params.id))));

  // ---------- MCP (Streamable HTTP, stateless, bearer token per user) ----------
  const mcpHandler = async (req: Request, res: Response) => {
    const user = await userFromToken(req.db, bearer(req.headers.authorization));
    if (!user) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="twiggy", error="invalid_token", error_description="Get a token via POST /api/eval/token or the Genie profile page"');
      return res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized: missing or invalid bearer token" }, id: null });
    }
    if (req.method !== "POST") {
      // Stateless server: no standalone GET stream / session DELETE.
      return res.status(405).setHeader("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
    }
    const server = buildMcpServer(req.db, user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
  app.all("/mcp", (req, res, next) => mcpHandler(req, res).catch(next));

  // ---------- Web app ----------
  const dist = join(process.cwd(), "web", "dist");
  if (existsSync(dist)) {
    // Hashed assets can be cached forever; index.html must always be revalidated so a new build is picked up.
    app.use("/assets", express.static(join(dist, "assets"), { immutable: true, maxAge: "1y" }));
    app.use(express.static(dist, { index: false, maxAge: 0 }));
    app.get(/^\/(?!api|mcp).*/, (_req, res, next) => {
      res.setHeader("Cache-Control", "no-cache");
      // root option: an absolute path under a dot-folder (e.g. ~/.config) would be refused by send().
      res.sendFile("index.html", { root: dist }, (err) => err && next());
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    if (err instanceof z.ZodError) return res.status(400).json({ error: { code: "BAD_INPUT", message: err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") } });
    if (err instanceof SyntaxError) return res.status(400).json({ error: { code: "BAD_JSON", message: "Malformed JSON body" } });
    console.error(err);
    res.status(500).json({ error: { code: "INTERNAL", message: "Internal error" } });
  });
  return app;
}
