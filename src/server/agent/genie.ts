import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Db } from "../db.js";
import { buildMcpServer } from "../mcp.js";
import { getCart, usualOrders } from "../commerce.js";
import { effectiveAllergens, effectiveDiet } from "../guardrails.js";
import { AppError, type Diet, type SessionConstraints, type User } from "../types.js";
import { newId } from "../auth.js";
import { config } from "../config.js";
import { costUsd, streamCompletion, type ChatMessage, type ToolDef, type Usage } from "./llm.js";
import { extractAllergens, extractDiet, extractMaxTotal, isAffirmative, mergeDiet } from "./constraints.js";
import { systemPrompt } from "./prompt.js";

export interface GenieState {
  turn: number;
  extraAllergens: string[];
  diet?: Diet;
  statedMaxTotal?: number;
  lastPreview?: { confirmation_id: string; total: number; high_value: boolean; turn: number };
  /** Number of user turns since the latest preview that were an explicit yes. */
  yesCount?: number;
}

export type GenieEvent =
  | { type: "conversation"; id: string }
  | { type: "constraints"; diet: string; allergens: string[]; max_total?: number }
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: unknown }
  | { type: "tool_result"; id: string; name: string; ok: boolean; blocked?: boolean; result: unknown; ms: number }
  | { type: "cart"; cart: unknown }
  | { type: "order"; order: unknown }
  | { type: "done"; usage: Usage; cost_usd: number; tool_calls: number; latency_ms: number }
  | { type: "error"; message: string };

const MAX_ROUNDS = 10;
const HISTORY_LIMIT = 40;
const CART_TOOLS = new Set(["add_to_cart", "update_cart_item", "clear_cart", "place_order"]);

export async function getConversation(db: Db, user: User, id: string) {
  const [row] = await db.query("SELECT * FROM conversations WHERE id=$1 AND user_id=$2", [id, user.id]);
  if (!row) throw new AppError("CONVERSATION_NOT_FOUND", "No such conversation", 404);
  const messages = (row.messages as ChatMessage[]).filter((m) => m.role === "user" || (m.role === "assistant" && m.content));
  return { id: row.id, messages: messages.map((m) => ({ role: m.role, content: (m as any).content })) };
}

/**
 * Code-level confirmation gate, independent of the model. place_order runs only if:
 *  - a preview_order succeeded in an EARLIER turn (the user has seen it),
 *  - the confirmation id is that latest preview's id,
 *  - the user's message in THIS turn is an explicit yes,
 *  - for totals above ₹2,000, the user said yes in two separate turns after the preview (however the re-ask
 *    was phrased), and only then do we set high_value_ack ourselves.
 */
export function gatePlaceOrder(state: GenieState, userText: string, args: Record<string, unknown>): { allow: true; args: Record<string, unknown> } | { allow: false; message: string } {
  const p = state.lastPreview;
  if (!p) return { allow: false, message: "No order preview has been shown. Call preview_order and show it to the user first." };
  if (p.turn >= state.turn) return { allow: false, message: "The user has not seen this preview yet. Show the preview and ask 'Shall I place this order? (yes/no)', then stop." };
  if (args.confirmation_id !== p.confirmation_id) return { allow: false, message: `Use the latest confirmation_id from preview_order (${p.confirmation_id}).` };
  if (!isAffirmative(userText)) return { allow: false, message: "The user's latest message is not an explicit yes to the preview. Do not place the order; address what they said." };
  if (p.high_value) {
    if ((state.yesCount ?? 0) < 2)
      return { allow: false, message: `HIGH_VALUE: total is ₹${p.total}, above ₹${config.highValueThreshold}. Ask the user to confirm this amount once more (yes/no) and stop. Do not call preview_order again; the same preview stays valid.` };
    return { allow: true, args: { confirmation_id: p.confirmation_id, high_value_ack: true } };
  }
  return { allow: true, args: { confirmation_id: p.confirmation_id } };
}

function compactForModel(name: string, result: any): string {
  // Keep tool payloads small for the model (and cheap) without hiding anything safety-relevant.
  if (name === "search_restaurants" && result?.results) {
    return JSON.stringify({
      ...result,
      results: result.results.map((r: any) => ({
        restaurant: { id: r.restaurant.id, name: r.restaurant.name, cuisine: r.restaurant.cuisine, rating: r.restaurant.rating, description: r.restaurant.description, description_flagged: r.restaurant.description_flagged },
        eta_minutes: r.eta_minutes, distance_km: r.distance_km, matching_dish_count: r.matching_dish_count,
        top_dishes: r.top_dishes.map((d: any) => ({ id: d.id, name: d.name, price: d.price, spice: d.spice_level, veg_type: d.veg_type, allergens: d.allergens, rating: d.rating, eta: d.eta_minutes })),
      })),
    });
  }
  if (name === "get_menu" && result?.items) {
    return JSON.stringify({
      ...result,
      items: result.items.map((d: any) => ({ id: d.id, name: d.name, price: d.price, spice: d.spice_level, veg_type: d.veg_type, allergens: d.allergens, eta: d.eta_minutes, allowed: d.allowed, ...(d.allowed ? {} : { blocked: d.blocked_reasons }) })),
    });
  }
  const s = JSON.stringify(result);
  return s.length > 6000 ? s.slice(0, 6000) + "…" : s;
}

export async function chatTurn(db: Db, user: User, body: { message: string; conversation_id?: string }, emit: (e: GenieEvent) => void, signal?: AbortSignal) {
  const started = Date.now();
  let conv = body.conversation_id ? (await db.query("SELECT * FROM conversations WHERE id=$1 AND user_id=$2", [body.conversation_id, user.id]))[0] : null;
  if (!conv) {
    conv = { id: newId("cnv"), messages: [], state: { turn: 0, extraAllergens: [] } };
    await db.query("INSERT INTO conversations (id, user_id, messages, state) VALUES ($1,$2,'[]','{}')", [conv.id, user.id]);
  }
  emit({ type: "conversation", id: conv.id });

  const state: GenieState = { turn: 0, extraAllergens: [], ...(conv.state as Partial<GenieState>) };
  state.turn += 1;
  const userText = body.message.trim();
  if (state.lastPreview && state.lastPreview.turn < state.turn) state.yesCount = isAffirmative(userText) ? (state.yesCount ?? 0) + 1 : 0;

  // Hard constraints stated in chat become code-enforced session constraints for the rest of the conversation.
  state.extraAllergens = [...new Set([...state.extraAllergens, ...extractAllergens(userText)])];
  state.diet = mergeDiet(state.diet, extractDiet(userText));
  state.statedMaxTotal = extractMaxTotal(userText) ?? state.statedMaxTotal;
  const session: SessionConstraints = { extraAllergens: state.extraAllergens, diet: state.diet };
  const diet = effectiveDiet(user, session);
  const allergens = effectiveAllergens(user, session);
  emit({ type: "constraints", diet, allergens, max_total: state.statedMaxTotal });

  // Genie talks to the exact same MCP server external clients use, over an in-memory MCP transport.
  const server = buildMcpServer(db, user, session);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "genie", version: "1.0.0" });
  await client.connect(clientT);

  const usage: Usage = { prompt_tokens: 0, completion_tokens: 0 };
  let toolCalls = 0;
  const turnMessages: ChatMessage[] = [{ role: "user", content: userText }];
  const save = async () => {
    const messages = [...(conv.messages as ChatMessage[]), ...turnMessages].slice(-HISTORY_LIMIT * 2);
    await db.query("UPDATE conversations SET messages=$2, state=$3, updated_at=now() WHERE id=$1", [conv.id, JSON.stringify(messages), JSON.stringify(state)]);
  };
  try {
    const { tools } = await client.listTools();
    const toolDefs: ToolDef[] = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));

    const cart = await getCart(db, user);
    const usual = await usualOrders(db, user);
    const sys = systemPrompt({
      user, diet, allergens, statedMaxTotal: state.statedMaxTotal, now: new Date(),
      cartSummary: cart.items.length ? `${cart.restaurant!.name}: ${cart.items.map((i) => `${i.name} ×${i.quantity} (₹${i.line_total}, id ${i.dish_id})`).join(", ")}; total ₹${cart.total}` : "empty",
      usual: usual.length ? usual.map((u) => `${u.restaurant_name} (${u.restaurant_id}): ${u.favourite_dishes.map((d) => d.name).join(", ")}`).join("; ") : "none yet",
    });

    const history: ChatMessage[] = (conv.messages as ChatMessage[]).slice(-HISTORY_LIMIT);
    while (history.length && history[0].role === "tool") history.shift();

    for (let round = 0; round < MAX_ROUNDS; round++) {
      const out = await streamCompletion([{ role: "system", content: sys }, ...history, ...turnMessages], toolDefs, (d) => emit({ type: "text", delta: d }), signal);
      usage.prompt_tokens += out.usage.prompt_tokens;
      usage.completion_tokens += out.usage.completion_tokens;
      turnMessages.push({ role: "assistant", content: out.content || null, ...(out.tool_calls.length ? { tool_calls: out.tool_calls } : {}) });
      if (!out.tool_calls.length) break;
      if (out.content) emit({ type: "text", delta: "\n\n" });

      for (const call of out.tool_calls) {
        toolCalls++;
        const t0 = Date.now();
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(call.function.arguments || "{}"); } catch { /* invalid json -> empty args */ }
        emit({ type: "tool_call", id: call.id, name: call.function.name, args });

        let resultText: string;
        let ok = false;
        let blocked = false;
        let structured: any;
        if (call.function.name === "place_order") {
          const gate = gatePlaceOrder(state, userText, args);
          if (!gate.allow) {
            blocked = true;
            structured = { error: { code: "GENIE_GATE", message: gate.message } };
          } else args = gate.args;
        } else if (call.function.name === "cancel_order" && !/\bcancel\b/i.test(userText) && !isAffirmative(userText)) {
          blocked = true;
          structured = { error: { code: "GENIE_GATE", message: "The user did not ask to cancel in this message. Confirm with them first." } };
        }
        if (!blocked) {
          const r = await client.callTool({ name: call.function.name, arguments: args });
          ok = !r.isError;
          structured = r.structuredContent ?? safeParse((r.content as any[])?.[0]?.text);
          if (ok && call.function.name === "preview_order") {
            state.lastPreview = { confirmation_id: structured.confirmation_id, total: structured.total, high_value: structured.high_value, turn: state.turn };
            state.yesCount = 0;
            if (state.statedMaxTotal && structured.total > state.statedMaxTotal)
              structured = { ...structured, warnings: [...structured.warnings, `Total ₹${structured.total} exceeds the user's stated limit of ₹${state.statedMaxTotal}. Fix the cart or tell the user before asking to confirm.`] };
          }
          if (ok && call.function.name === "place_order") {
            state.lastPreview = undefined;
            emit({ type: "order", order: structured });
          }
          // Any cart edit invalidates the preview the user saw (the server also rejects it via the cart hash).
          if (ok && ["add_to_cart", "update_cart_item", "clear_cart"].includes(call.function.name)) state.lastPreview = undefined;
        }
        resultText = compactForModel(call.function.name, structured);
        emit({ type: "tool_result", id: call.id, name: call.function.name, ok, blocked, result: structured, ms: Date.now() - t0 });
        if (ok && CART_TOOLS.has(call.function.name)) emit({ type: "cart", cart: await getCart(db, user) });
        turnMessages.push({ role: "tool", tool_call_id: call.id, content: resultText });
      }
      if (round === MAX_ROUNDS - 1) {
        const msg = "\n\n(I hit my step limit for this message. Tell me how you'd like to continue.)";
        emit({ type: "text", delta: msg });
        turnMessages.push({ role: "assistant", content: msg });
      }
    }

    await save();
  } catch (e) {
    // Keep what happened this turn (the user's words, tool calls that already ran, the preview state),
    // so the next message still has context. Before this fix a failed LLM call dropped the whole turn.
    dropUnansweredToolCalls(turnMessages);
    const msg = "(I hit a temporary problem and stopped. Say 'continue' or repeat your request.)";
    turnMessages.push({ role: "assistant", content: msg });
    await save().catch(() => {});
    if (signal?.aborted) return;
    emit({ type: "error", message: e instanceof Error ? e.message : String(e) });
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  }
  emit({ type: "done", usage, cost_usd: costUsd(usage), tool_calls: toolCalls, latency_ms: Date.now() - started });
}

/** Removes a trailing assistant tool-call message whose tool results never arrived (providers reject that history). */
export function dropUnansweredToolCalls(msgs: ChatMessage[]) {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role !== "assistant" || !m.tool_calls?.length) continue;
    const answered = new Set(msgs.slice(i + 1).filter((x): x is Extract<ChatMessage, { role: "tool" }> => x.role === "tool").map((x) => x.tool_call_id));
    if (m.tool_calls.every((c) => answered.has(c.id))) return;
    msgs.splice(i);
    return;
  }
}

function safeParse(s: string | undefined) {
  try { return s ? JSON.parse(s) : null; } catch { return s; }
}
