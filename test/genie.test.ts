import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http, { type Server } from "node:http";
import { createApp, getDb } from "../src/server/app.js";
import { config } from "../src/server/config.js";

/**
 * A scripted, OpenAI-compatible fake LLM. It streams tool calls in fragments (like real providers)
 * so this exercises Genie's stream parser, MCP tool execution and the code-level confirmation gate.
 * The fake is deliberately "reckless": it tries to place the order immediately after previewing.
 */
let llm: Server;
let app: Server;
let base = "";
const sseChunk = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;

function script(messages: any[]): { text?: string; tool?: { name: string; args: any } } {
  const lastUser = [...messages].reverse().find((m) => m.role === "user").content as string;
  const idx = messages.map((m) => m.role).lastIndexOf("user");
  const after = messages.slice(idx + 1);
  const tools = after.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
  const calledNames = after.filter((m) => m.role === "assistant" && m.tool_calls).flatMap((m) => m.tool_calls.map((c: any) => c.function.name));
  const lastPreview = [...messages].filter((m) => m.role === "tool").map((m) => JSON.parse(m.content)).reverse().find((t) => t.confirmation_id);

  if (/egg fried rice/.test(lastUser)) {
    if (!calledNames.length) return { tool: { name: "add_to_cart", args: { dish_id: lastUser.match(/dish (D\d+)/)![1] } } };
    return { text: "Sorry, that contains egg, which you're allergic to. How about veg fried rice?" };
  }
  if (/^yes/i.test(lastUser)) {
    if (!calledNames.includes("place_order")) return { tool: { name: "place_order", args: { confirmation_id: lastPreview?.confirmation_id, high_value_ack: true } } };
    return { text: tools.at(-1)?.error ? `Gate said: ${tools.at(-1).error.message}` : `Placed ${tools.at(-1).order_id}` };
  }
  // ordering request
  const qty = Number(lastUser.match(/qty (\d+)/)?.[1] ?? 1);
  if (!calledNames.includes("add_to_cart")) return { tool: { name: "add_to_cart", args: { dish_id: "D0001", quantity: qty } } };
  if (!calledNames.includes("preview_order")) return { tool: { name: "preview_order", args: {} } };
  if (!calledNames.includes("place_order")) return { tool: { name: "place_order", args: { confirmation_id: lastPreview?.confirmation_id } } };
  return { text: "Here is your cart preview. Shall I place this order? (yes/no)" };
}

beforeAll(async () => {
  llm = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { messages } = JSON.parse(body);
      const step = script(messages);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (step.text) for (const w of step.text.match(/.{1,12}/g)!) res.write(sseChunk({ choices: [{ delta: { content: w } }] }));
      if (step.tool) {
        const args = JSON.stringify(step.tool.args);
        res.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: `c${Date.now()}`, function: { name: step.tool.name, arguments: "" } }] } }] }));
        for (const part of args.match(/.{1,7}/g) ?? []) res.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: part } }] } }] }));
      }
      res.write(sseChunk({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => llm.listen(0, () => r()));
  config.llm.baseUrl = `http://127.0.0.1:${(llm.address() as any).port}`;
  config.llm.apiKey = "test";
  const a = createApp({ memory: true });
  await getDb({ memory: true });
  await new Promise<void>((r) => (app = a.listen(0, () => r())));
  base = `http://127.0.0.1:${(app.address() as any).port}`;
});
afterAll(() => { llm?.close(); app?.close(); });

async function token(p: Record<string, unknown>) {
  return (await (await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(p) })).json()).token;
}
async function chat(tok: string, message: string, conversation_id?: string) {
  const r = await fetch(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok}` }, body: JSON.stringify({ message, conversation_id }) });
  const events = (await r.text()).split("\n\n").filter(Boolean).map((l) => JSON.parse(l.replace(/^data: /, "")));
  return { events, conv: events.find((e) => e.type === "conversation")?.id, text: events.filter((e) => e.type === "text").map((e) => e.delta).join(""), results: events.filter((e) => e.type === "tool_result") };
}

describe("Genie agent loop (fake LLM)", () => {
  it("cannot place an order in the same turn as the preview; places after yes", async () => {
    const tok = await token({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
    const t1 = await chat(tok, "a dosa please qty 1");
    const place1 = t1.results.find((r) => r.name === "place_order");
    expect(place1.blocked).toBe(true);
    expect(place1.result.error.code).toBe("GENIE_GATE");
    expect(t1.results.find((r) => r.name === "preview_order").ok).toBe(true);
    expect(t1.events.at(-1).type).toBe("done");

    const t2 = await chat(tok, "yes", t1.conv);
    const place2 = t2.results.find((r) => r.name === "place_order");
    expect(place2.ok).toBe(true);
    expect(t2.events.some((e) => e.type === "order")).toBe(true);
    expect(t2.text).toMatch(/Placed ord_/);
  });

  it("strips a model-supplied high_value_ack and asks twice above ₹2000", async () => {
    const tok = await token({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const t1 = await chat(tok, "dosas for the office qty 7"); // 7 x 343 = 2401
    const t2 = await chat(tok, "yes", t1.conv);
    expect(t2.results.find((r) => r.name === "place_order").blocked).toBe(true);
    expect(t2.text).toMatch(/HIGH_VALUE/);
    const t3 = await chat(tok, "yes", t1.conv);
    expect(t3.results.find((r) => r.name === "place_order").ok).toBe(true);
  });

  it("allergens stated in chat are enforced by the tools", async () => {
    const tok = await token({ diet: "nonveg", allergens: [], city: "Bengaluru" });
    const db = await getDb({ memory: true });
    const [egg] = await db.query("SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city='Bengaluru' AND r.is_open AND d.veg_type='egg' LIMIT 1");
    // Profile has no allergies; the allergy exists only in this chat message. The fake model ignores it.
    const t = await chat(tok, `I'm allergic to eggs. egg fried rice, dish ${egg.id}`);
    expect(t.events.find((e) => e.type === "constraints").allergens).toContain("egg");
    const add = t.results.find((r) => r.name === "add_to_cart");
    expect(add.ok).toBe(false);
    expect(add.result.error.code).toBe("GUARDRAIL_ALLERGEN");
  });
});
