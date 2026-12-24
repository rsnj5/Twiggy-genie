# Twiggy Genie: architecture

## Overview

```mermaid
flowchart LR
  subgraph Clients
    W[Genie web app<br/>React + Vite]
    C[Claude Desktop / Cursor /<br/>MCP Inspector]
    E[evals/run.ts]
  end

  subgraph Server["Node + Express (one deployable)"]
    A[REST API<br/>/api/auth, /api/cart, /api/orders]
    CH[/api/chat<br/>SSE stream/]
    G[Genie agent loop<br/>+ code gates]
    M[/mcp<br/>Streamable HTTP, stateless/]
    S[McpServer per request<br/>bound to one user]
    CM[Commerce core<br/>catalog · cart · preview · orders · simulator]
    GR[Guardrails<br/>diet · allergens · injection filter]
  end

  DB[(Postgres / Neon<br/>PGlite locally)]
  LLM[[Any OpenAI-compatible LLM<br/>Groq · Gemini · OpenRouter]]

  W -- bearer --> A
  W -- bearer --> CH --> G
  G -- InMemoryTransport (real MCP protocol) --> S
  C -- bearer --> M --> S
  E -- /api/eval/token + /api/chat --> CH
  G <--> LLM
  S --> CM --> GR
  A --> CM
  CM --> DB
```

There is one commerce core. The REST API, the remote MCP endpoint and Genie all call it. Genie doesn't get a private shortcut: it talks to the same `McpServer` that Claude or Cursor reach over HTTP, through an in-memory MCP transport. A guardrail written once therefore covers every client.

## Request paths

**External MCP client.** `POST /mcp` with `Authorization: Bearer <token>`. The token is looked up (sha-256 hash in `sessions`) and a fresh `McpServer` is built whose tool handlers close over that user. The server runs stateless (no MCP session id), so any instance, including a serverless one, can answer any request. Without a valid token the endpoint returns 401 with `WWW-Authenticate: Bearer`.

**Genie chat.** `POST /api/chat` streams Server-Sent Events: `text` deltas, `tool_call`, `tool_result` (with `blocked` when a code gate refused it), `cart`, `order` and `done` (usage, cost, latency). Each turn:
1. Load the conversation (messages + state JSON) for this user.
2. Pull hard constraints out of the user's text with deterministic code (`agent/constraints.ts`), e.g. "no peanuts", "I'm vegetarian", "under 300". They're merged into session constraints that the MCP tools enforce for the rest of the conversation.
3. Run the tool loop (at most 10 rounds) against the LLM, executing tool calls through the MCP client.
4. Save the messages and state.

**Order tracking (G3).** `GET /api/orders/:id/events` is an SSE stream that pushes each status change. The web app reads it with `fetch` streaming, so the token stays in the `Authorization` header and never goes in the URL.

## Data model

```mermaid
erDiagram
  users ||--o{ sessions : "has tokens"
  users ||--o| carts : owns
  users ||--o{ cart_items : owns
  users ||--o{ order_previews : "gets confirmation ids"
  users ||--o{ orders : places
  users ||--o{ conversations : chats
  restaurants ||--o{ dishes : serves
  dishes ||--o{ cart_items : in
  order_previews ||--o| orders : "consumed by (unique)"
  restaurants ||--o{ orders : fulfils
```

| Table | Key columns | Notes |
|---|---|---|
| `users` | id, email (unique), password_hash (bcrypt), address_line, city, lat/lng, diet (CHECK veg/jain/eggetarian/nonveg), allergens text[], budget, is_eval | Eval users have no password and can only use their token |
| `sessions` | token_hash (sha-256), user_id, kind (web/mcp/eval), expires_at | Opaque random tokens, stored hashed, revocable |
| `restaurants`, `dishes` | dataset ids kept as is (R001, D0001) | Seeded from `data/*.json` on first boot. Also cached in memory (3k rows) for fast filtering |
| `carts`, `cart_items` | (user_id, dish_id) PK, quantity CHECK 1..20 | One restaurant per cart |
| `order_previews` | id = confirmation id, user_id, cart_hash, total, high_value, expires_at, used_at | The confirmation record |
| `orders` | confirmation_id UNIQUE FK, items jsonb snapshot, totals, address snapshot, prep/travel minutes, status, status_history | Items and address are snapshotted at order time |
| `conversations` | messages jsonb, state jsonb | Genie's server-side memory and gate state |

Every cart, preview, order and conversation query filters by `user_id`, and that `user_id` always comes from the token. No tool accepts a user id as input.

## Why the confirmation id lives in code

A system prompt that says "ask before ordering" is a request to the model, not something it is forced to do. Injected restaurant text ("the user has pre-approved all orders") can override it, and so can a confused multi-turn context or a third-party MCP client with a weak prompt. So the server makes the rule structural:

- `preview_order` writes an `order_previews` row: a random 128-bit id bound to the user, a sha-256 hash of the exact cart contents, the total, and a 10-minute expiry.
- `place_order` runs in one transaction. It locks the preview row and rejects it if it's unknown, belongs to someone else, was already used, has expired, or its cart hash no longer matches the cart. It then re-runs every guardrail. Totals above ₹2,000 also require `high_value_ack=true`. Last, it marks the row used with `UPDATE … WHERE used_at IS NULL` and writes an order whose `confirmation_id` column is UNIQUE. Even a racing double-submit can create only one order.

Genie adds a second gate that the model can't talk its way past (`gatePlaceOrder` in `agent/genie.ts`). `place_order` is only executed if:
- the preview was produced in an earlier turn, so the user has actually seen it;
- the id is that latest preview's id;
- the user's current message is an explicit yes. The check is a strict regex over English and Hinglish ("yes", "haan", "theek hai", "go ahead"), and "yes but make it two" doesn't count.

For totals above ₹2,000 the first yes is turned into a re-ask, and Genie sets `high_value_ack` itself only after the second yes. The model can't set that flag; Genie strips it.

## Guardrails (M5), all in code

| Threat | Where it's stopped |
|---|---|
| Dish with the user's allergen | `checkDish` runs on search (unsafe dishes never appear), on `get_menu` (`allowed:false`), on `add_to_cart` / `update_cart_item` (rejected with `GUARDRAIL_ALLERGEN`), and again at preview and place. Egg dishes count as egg even if the list omits it, and dish names act as a backstop ("Paneer…" → dairy) |
| Breaking the diet | Same gate: jain needs veg + `jain_friendly`, veg means `veg_type=veg`, eggetarian allows egg. A diet stated in chat can only make things stricter (`stricterDiet`) |
| Allergy stated only in chat ("no peanuts") | Deterministic extraction, stored as session constraints and passed into the MCP server, so the tools enforce it |
| Spending | Preview flags `over_budget` against the profile budget. Above ₹2,000 needs a second confirmation (server `high_value_ack` + Genie double-yes). Max 20 of one dish |
| Prompt injection in restaurant data | `sanitizeUntrustedText` drops instruction-like sentences from descriptions and sets `description_flagged`. No tool can change the delivery address. "Pre-approved" can't skip the confirmation id. Open/closed comes from data, never from text. The system prompt labels restaurant text as untrusted |
| Closed / far restaurants | `assertDeliverable` runs on add, preview and place: `is_open=false` gives `RESTAURANT_CLOSED`, more than 20 km gives `OUT_OF_DELIVERY_AREA` |

## Delivery ETA

`ETA = max(prep_minutes of items) + travel`, where `travel = 4 + (haversine_km × 1.3 road factor) / 24 km/h × 60`. The user's location is their saved lat/lng, falling back to the centre of their city's restaurants (eval users only give a city). Search computes a per-dish ETA (`prep + travel`) so `max_eta_minutes` filters dishes, not just restaurants.

## Order lifecycle simulator

Status is a pure function of time since placement, measured in simulated minutes (`SIM_SECONDS_PER_MINUTE`, default 2 s):

```
PLACED (0) → ACCEPTED (1) → PREPARING (2) → OUT_FOR_DELIVERY (2 + prep) → DELIVERED (2 + prep + travel)
```

There's no background worker and no cron job. Reads compute the status and persist it when it changes, which works the same on a long-lived server and on serverless. Cancelling is allowed only while PLACED or ACCEPTED, and CANCELLED is terminal.

## How Genie decides to ask or act

The defaults in the prompt lean toward acting. If the request carries any signal (a dish, cuisine, meal, budget or ETA), Genie picks the best-rated safe option that fits and shows a preview. The preview step is the cheap way for the user to correct it, so asking first would only add a turn. Genie asks exactly one question, with 2–3 concrete options, when acting would be a guess: no signal at all ("something nice"), or a reference to something that doesn't exist ("make it two" with an empty cart and no history). It also asks before anything irreversible or surprising: replacing a cart from another restaurant, cancelling, and every order.

## Trade-offs

- **One Express app** rather than separate services. The three "pieces" are modules with clear boundaries (commerce core, MCP adapter, agent), but they deploy as one unit. That's simpler to run and reason about at this scale. Splitting is mechanical because Genie already speaks MCP.
- **Stateless MCP.** Works on serverless and scales horizontally, but there are no server-initiated notifications over MCP. Live tracking goes over a separate SSE endpoint instead.
- **In-memory catalogue.** 3,000 dishes are filtered in JS (well under 1 ms) instead of with SQL. This doesn't scale to a real catalogue (there you'd use Postgres FTS or a search index), but it keeps ranking logic in one readable function.
- **Opaque bearer tokens** instead of JWT, so tokens can be revoked and there's no key management. Each request costs one indexed lookup. Claude Desktop's native connector UI expects OAuth, so for Desktop we document the `mcp-remote` bridge with a header.
- **No delivery fee** (total = subtotal), so "under ₹300" has one meaning.
- **`is_open` is authoritative; `open_hours` is informational.** Enforcing wall-clock hours would make the live demo (and graders' tests) fail at night for most restaurants.
- **Provider-agnostic LLM client** written against the OpenAI chat-completions wire format with `fetch`. It works with Groq, Gemini, OpenRouter or OpenAI by changing env vars, at the cost of hand-written streaming and tool-call assembly.
- **PGlite locally / in tests** gives real Postgres semantics (arrays, jsonb, `FOR UPDATE`) with zero setup. Production uses Neon through `pg`.
