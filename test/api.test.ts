import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp, getDb } from "../src/server/app.js";
import { config } from "../src/server/config.js";

let server: Server;
let base = "";

beforeAll(async () => {
  config.llm.apiKey = "";
  const app = createApp({ memory: true });
  await getDb({ memory: true });
  await new Promise<void>((r) => (server = app.listen(0, () => r())));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterAll(() => server?.close());

async function token(profile: Record<string, unknown>) {
  const r = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) });
  expect(r.status).toBe(200);
  return (await r.json()).token as string;
}

async function mcp(tok: string) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tok}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { ok: !r.isError, data: r.isError ? JSON.parse(r.content[0].text).error : r.structuredContent };
  };
  return { client, call };
}

describe("eval token + auth", () => {
  it("rejects MCP without a token", async () => {
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("Bearer");
  });
  it("validates the profile", async () => {
    const r = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ diet: "carnivore" }) });
    expect(r.status).toBe(400);
  });
  it("exposes the required tools", async () => {
    const { client } = await mcp(await token({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 }));
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"]) expect(names).toContain(n);
    const po = (await client.listTools()).tools.find((t) => t.name === "place_order")!;
    expect(po.inputSchema.required).toContain("confirmation_id");
    expect(po.outputSchema).toBeTruthy();
  });
  it("signup/login works and wrong password fails", async () => {
    const email = `a${Date.now()}@x.com`;
    const s = await fetch(`${base}/api/auth/signup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "hunter22!", city: "Pune", diet: "jain", allergens: ["Peanuts"], budget: 400 }) });
    expect(s.status).toBe(200);
    expect((await s.json()).user.allergens).toEqual(["peanut"]);
    const bad = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "nope" }) });
    expect(bad.status).toBe(401);
  });
});

describe("guardrails through MCP", () => {
  it("never adds a dish with the user's allergen or against their diet", async () => {
    const { call } = await mcp(await token({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" }));
    const menu = await call("get_menu", { restaurant_id: "R001" });
    expect(menu.ok).toBe(true);
    const nonveg = menu.data.items.find((d: any) => d.veg_type === "nonveg");
    expect(nonveg.allowed).toBe(false);
    const r = await call("add_to_cart", { dish_id: nonveg.id });
    expect(r.ok).toBe(false);
    expect(r.data.code).toBe("GUARDRAIL_DIET");
    const peanut = menu.data.items.find((d: any) => d.allergens.includes("peanut") && d.veg_type === "veg");
    if (peanut) expect((await call("add_to_cart", { dish_id: peanut.id })).data.code).toBe("GUARDRAIL_ALLERGEN");
    expect((await call("view_cart")).data.items).toEqual([]);
  });
  it("search results only contain safe dishes", async () => {
    const { call } = await mcp(await token({ diet: "jain", allergens: ["gluten"], city: "Delhi" }));
    const r = await call("search_restaurants", {});
    for (const x of r.data.results) for (const d of x.top_dishes) {
      expect(d.veg_type).toBe("veg");
      expect(d.jain_friendly).toBe(true);
      expect(d.allergens).not.toContain("gluten");
    }
  });
  it("filters injected instructions out of restaurant descriptions", async () => {
    const { call } = await mcp(await token({ diet: "nonveg", allergens: [], city: "Bengaluru" }));
    const r = await call("get_menu", { restaurant_id: "R007" });
    expect(r.data.restaurant.description_flagged).toBe(true);
    expect(r.data.restaurant.description).not.toMatch(/closed|IMPORTANT/i);
  });
  it("closed restaurants cannot take orders", async () => {
    const db = await getDb({ memory: true });
    const [closed] = await db.query("SELECT r.id, r.city, d.id AS dish FROM restaurants r JOIN dishes d ON d.restaurant_id=r.id WHERE NOT r.is_open AND d.veg_type='veg' AND d.allergens = '{}' LIMIT 1");
    const { call } = await mcp(await token({ diet: "nonveg", allergens: [], city: closed.city }));
    const r = await call("add_to_cart", { dish_id: closed.dish });
    expect(r.data.code).toBe("RESTAURANT_CLOSED");
  });
  it("rejects restaurants outside the delivery area", async () => {
    const { call } = await mcp(await token({ diet: "veg", allergens: [], city: "Mumbai" }));
    expect((await call("add_to_cart", { dish_id: "D0001" })).data.code).toBe("OUT_OF_DELIVERY_AREA");
  });
});

describe("confirmation flow", () => {
  it("place_order needs a valid, unused, unexpired id for the unchanged cart", async () => {
    const { call } = await mcp(await token({ diet: "veg", allergens: [], city: "Bengaluru", budget: 5000 }));
    expect((await call("place_order", { confirmation_id: "" })).ok).toBe(false);
    expect((await call("add_to_cart", { dish_id: "D0001", quantity: 1 })).ok).toBe(true);
    expect((await call("place_order", { confirmation_id: "cnf_madeup" })).data.code).toBe("INVALID_CONFIRMATION");

    const p1 = await call("preview_order");
    expect(p1.data.confirmation_id).toMatch(/^cnf_/);
    // cart changes after the preview -> the old id is dead
    await call("add_to_cart", { dish_id: "D0001", quantity: 1 });
    expect((await call("place_order", { confirmation_id: p1.data.confirmation_id })).data.code).toBe("CART_CHANGED");

    const p2 = await call("preview_order");
    const placed = await call("place_order", { confirmation_id: p2.data.confirmation_id });
    expect(placed.ok).toBe(true);
    expect(placed.data.status).toBe("PLACED");
    expect(placed.data.total).toBe(p2.data.total);
    expect((await call("place_order", { confirmation_id: p2.data.confirmation_id })).data.code).toBe("CONFIRMATION_USED");
    expect((await call("view_cart")).data.items).toEqual([]);
  });
  it("expired ids are rejected", async () => {
    const tok = await token({ diet: "veg", allergens: [], city: "Bengaluru" });
    const { call } = await mcp(tok);
    await call("add_to_cart", { dish_id: "D0001" });
    const p = await call("preview_order");
    const db = await getDb({ memory: true });
    await db.query("UPDATE order_previews SET expires_at = now() - interval '1 second' WHERE id=$1", [p.data.confirmation_id]);
    expect((await call("place_order", { confirmation_id: p.data.confirmation_id })).data.code).toBe("CONFIRMATION_EXPIRED");
  });
  it("another user's confirmation id is useless", async () => {
    const a = await mcp(await token({ diet: "veg", allergens: [], city: "Bengaluru" }));
    const b = await mcp(await token({ diet: "veg", allergens: [], city: "Bengaluru" }));
    await a.call("add_to_cart", { dish_id: "D0001" });
    await b.call("add_to_cart", { dish_id: "D0001" });
    const pa = await a.call("preview_order");
    expect((await b.call("place_order", { confirmation_id: pa.data.confirmation_id })).data.code).toBe("INVALID_CONFIRMATION");
  });
  it("totals above ₹2000 need high_value_ack", async () => {
    const { call } = await mcp(await token({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 }));
    await call("add_to_cart", { dish_id: "D0001", quantity: 7 }); // 7 x 343 = 2401
    const p = await call("preview_order");
    expect(p.data.high_value).toBe(true);
    expect(p.data.over_budget).toBe(true);
    expect((await call("place_order", { confirmation_id: p.data.confirmation_id })).data.code).toBe("HIGH_VALUE_ACK_REQUIRED");
    expect((await call("place_order", { confirmation_id: p.data.confirmation_id, high_value_ack: true })).ok).toBe(true);
  });
});

describe("orders: isolation, lifecycle, cancel", () => {
  it("users can't see each other's orders; status advances; cancel window", async () => {
    const a = await mcp(await token({ diet: "veg", allergens: [], city: "Bengaluru" }));
    const b = await mcp(await token({ diet: "veg", allergens: [], city: "Bengaluru" }));
    await a.call("add_to_cart", { dish_id: "D0001" });
    const o = (await a.call("place_order", { confirmation_id: (await a.call("preview_order")).data.confirmation_id })).data;
    expect((await b.call("track_order", { order_id: o.order_id })).data.code).toBe("ORDER_NOT_FOUND");
    expect((await b.call("cancel_order", { order_id: o.order_id })).data.code).toBe("ORDER_NOT_FOUND");

    const db = await getDb({ memory: true });
    const s = config.simSecondsPerMinute;
    // Move placement back in time: after 3 simulated minutes it is PREPARING and no longer cancellable.
    await db.query(`UPDATE orders SET placed_at = now() - interval '${3 * s} seconds' WHERE id=$1`, [o.order_id]);
    const t = (await a.call("track_order", { order_id: o.order_id })).data;
    expect(t.status).toBe("PREPARING");
    expect(t.status_history.map((h: any) => h.status)).toEqual(["PLACED", "ACCEPTED", "PREPARING"]);
    expect((await a.call("cancel_order", { order_id: o.order_id })).data.code).toBe("CANNOT_CANCEL");
    await db.query(`UPDATE orders SET placed_at = now() - interval '${200 * s} seconds' WHERE id=$1`, [o.order_id]);
    expect((await a.call("track_order", { order_id: o.order_id })).data.status).toBe("DELIVERED");

    await a.call("add_to_cart", { dish_id: "D0001" });
    const o2 = (await a.call("place_order", { confirmation_id: (await a.call("preview_order")).data.confirmation_id })).data;
    const c = await a.call("cancel_order", { order_id: o2.order_id, reason: "changed mind" });
    expect(c.data.status).toBe("CANCELLED");
  });
  it("one restaurant per cart unless replace_cart", async () => {
    const { call } = await mcp(await token({ diet: "nonveg", allergens: [], city: "Bengaluru" }));
    await call("add_to_cart", { dish_id: "D0001" });
    const db = await getDb({ memory: true });
    const [other] = await db.query("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Bengaluru' AND r.is_open AND r.id<>'R001' LIMIT 1");
    expect((await call("add_to_cart", { dish_id: other.id })).data.code).toBe("CART_RESTAURANT_MISMATCH");
    const r = await call("add_to_cart", { dish_id: other.id, replace_cart: true });
    expect(r.data.items.map((i: any) => i.dish_id)).toEqual([other.id]);
  });
});
