import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ALLERGENS, CITIES, DIETS, api, getToken, setToken, sse, type Cart, type Diet, type Order, type User } from "./api";

// ---------------------------------------------------------------- App shell

export function App() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(!!getToken());

  useEffect(() => {
    if (!getToken()) return;
    api<{ user: User }>("/api/me")
      .then((r) => setUser(r.user))
      .catch(() => setToken(""))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <div className="center muted">Loading…</div>;
  if (!user) return <AuthScreen onAuth={(t, u) => { setToken(t); setUser(u); }} />;
  return <Shell user={user} setUser={setUser} onLogout={async () => { await api("/api/auth/logout", { method: "POST" }).catch(() => {}); setToken(""); localStorage.removeItem("tg_conv"); setUser(null); }} />;
}

function Shell({ user, setUser, onLogout }: { user: User; setUser: (u: User) => void; onLogout: () => void }) {
  const [cartVersion, setCartVersion] = useState(0);
  const [ordersVersion, setOrdersVersion] = useState(0);
  const [showProfile, setShowProfile] = useState(false);
  const bumpCart = useCallback(() => setCartVersion((v) => v + 1), []);
  const bumpOrders = useCallback(() => setOrdersVersion((v) => v + 1), []);

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand"><span className="logo">🧞</span> Twiggy <b>Genie</b></div>
        <div className="chips">
          <span className="chip">📍 {user.city}</span>
          <span className={`chip diet-${user.diet}`}>{dietLabel(user.diet)}</span>
          {user.allergens.map((a) => <span key={a} className="chip warn">no {a.replace("_", " ")}</span>)}
          <span className="chip">Budget ₹{user.budget}</span>
        </div>
        <div className="actions">
          <button className="ghost" onClick={() => setShowProfile(true)}>Profile & MCP</button>
          <button className="ghost" onClick={onLogout}>Log out</button>
        </div>
      </header>
      <main className="layout">
        <Chat user={user} onCart={bumpCart} onOrder={bumpOrders} />
        <aside className="side">
          <CartPanel version={cartVersion} onChange={bumpCart} />
          <OrdersPanel version={ordersVersion} />
        </aside>
      </main>
      {showProfile && <ProfileModal user={user} onClose={() => setShowProfile(false)} onSaved={(u) => { setUser(u); bumpCart(); }} />}
    </div>
  );
}

const dietLabel = (d: Diet) => ({ veg: "🟢 Veg", jain: "🟢 Jain", eggetarian: "🟡 Eggetarian", nonveg: "🔴 Non-veg" })[d];

// ---------------------------------------------------------------- Auth

function AuthScreen({ onAuth }: { onAuth: (token: string, user: User) => void }) {
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [form, setForm] = useState({ email: "", password: "", name: "", address_line: "", city: "Bengaluru", diet: "veg" as Diet, allergens: [] as string[], budget: 500 });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: unknown) => setForm((f) => ({ ...f, [k]: v }));

  async function submit(e?: React.FormEvent, override?: { email: string; password: string }) {
    e?.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const body = override ?? (mode === "login" ? { email: form.email, password: form.password } : form);
      const r = await api<{ token: string; user: User }>(override || mode === "login" ? "/api/auth/login" : "/api/auth/signup", { method: "POST", body: JSON.stringify(body) });
      onAuth(r.token, r.user);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      <div className="auth-card">
        <div className="brand big"><span className="logo">🧞</span> Twiggy <b>Genie</b></div>
        <p className="muted">Tell Genie what you feel like eating. It searches, builds your cart, and orders only after you say yes.</p>
        <div className="tabs">
          <button className={mode === "login" ? "active" : ""} onClick={() => setMode("login")}>Log in</button>
          <button className={mode === "signup" ? "active" : ""} onClick={() => setMode("signup")}>Sign up</button>
        </div>
        <form onSubmit={submit}>
          <label>Email<input type="email" required value={form.email} onChange={(e) => set("email", e.target.value)} /></label>
          <label>Password<input type="password" required minLength={mode === "signup" ? 8 : 1} value={form.password} onChange={(e) => set("password", e.target.value)} /></label>
          {mode === "signup" && <ProfileFields form={form} set={set} />}
          {err && mode === "signup" && <div className="error">{err}</div>}
          <button className="primary" disabled={busy}>{busy ? "…" : mode === "login" ? "Log in" : "Create account"}</button>
        </form>
        <button className="link" disabled={busy} onClick={() => submit(undefined, { email: "demo@twiggy.app", password: "twiggy-demo-123" })}>{busy ? "Signing in…" : "Use the demo account"} {busy ? "" : " (veg, peanut allergy, Bengaluru)"}</button>
        {err && mode === "login" && <div className="error">{err}</div>}
      </div>
    </div>
  );
}

function ProfileFields({ form, set }: { form: any; set: (k: string, v: unknown) => void }) {
  return (
    <>
      <label>Name<input value={form.name} onChange={(e) => set("name", e.target.value)} /></label>
      <label>Address<input value={form.address_line} placeholder="Flat, street, area" onChange={(e) => set("address_line", e.target.value)} /></label>
      <div className="row">
        <label>City<select value={form.city} onChange={(e) => set("city", e.target.value)}>{CITIES.map((c) => <option key={c}>{c}</option>)}</select></label>
        <label>Diet<select value={form.diet} onChange={(e) => set("diet", e.target.value)}>{DIETS.map((d) => <option key={d} value={d}>{d}</option>)}</select></label>
        <label>Default budget ₹<input type="number" min={50} value={form.budget} onChange={(e) => set("budget", Number(e.target.value))} /></label>
      </div>
      <fieldset>
        <legend>Allergies</legend>
        {ALLERGENS.map((a) => (
          <label key={a} className="check">
            <input type="checkbox" checked={form.allergens.includes(a)} onChange={(e) => set("allergens", e.target.checked ? [...form.allergens, a] : form.allergens.filter((x: string) => x !== a))} />
            {a.replace("_", " ")}
          </label>
        ))}
      </fieldset>
    </>
  );
}

function ProfileModal({ user, onClose, onSaved }: { user: User; onClose: () => void; onSaved: (u: User) => void }) {
  const [form, setForm] = useState({ ...user });
  const [msg, setMsg] = useState("");
  const [mcpToken, setMcpToken] = useState("");
  const set = (k: string, v: unknown) => setForm((f) => ({ ...f, [k]: v }));
  const mcpUrl = `${location.origin}/mcp`;

  async function save() {
    try {
      const r = await api<{ user: User }>("/api/me", { method: "PATCH", body: JSON.stringify({ name: form.name, address_line: form.address_line, city: form.city, diet: form.diet, allergens: form.allergens, budget: form.budget }) });
      onSaved(r.user);
      setMsg("Saved");
    } catch (e: any) {
      setMsg(e.message);
    }
  }

  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Profile</h2>
        <ProfileFields form={form} set={set} />
        <div className="row end">
          {msg && <span className="muted">{msg}</span>}
          <button className="primary" onClick={save}>Save</button>
        </div>
        <h2>Use Twiggy from Claude, Cursor or MCP Inspector</h2>
        <p className="muted small">Remote MCP server (Streamable HTTP) at <code>{mcpUrl}</code>. Authenticate with a personal bearer token.</p>
        <button onClick={async () => setMcpToken((await api<{ token: string }>("/api/me/mcp-token", { method: "POST" })).token)}>Generate MCP token</button>
        {mcpToken && (
          <pre className="code">{JSON.stringify({ mcpServers: { twiggy: { url: mcpUrl, headers: { Authorization: `Bearer ${mcpToken}` } } } }, null, 2)}</pre>
        )}
        <div className="row end"><button className="ghost" onClick={onClose}>Close</button></div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Chat

type Part = { type: "text"; text: string } | { type: "tool"; id: string; name: string; args: any; result?: any; ok?: boolean; blocked?: boolean; ms?: number } | { type: "order"; order: Order } | { type: "error"; text: string };
interface Turn { role: "user" | "assistant"; parts: Part[]; meta?: { tool_calls: number; latency_ms: number; cost_usd: number } }

function suggestions(diet: Diet): string[] {
  const h = new Date().getHours();
  const meal = h < 11 ? "breakfast" : h < 16 ? "lunch" : h < 19 ? "evening snack" : h < 23 ? "dinner" : "late-night snack";
  return [`Suggest a ${meal} under ₹300`, "Something spicy that arrives in 30 minutes", diet === "nonveg" ? "Chicken biryani for two" : diet === "jain" ? "A light Jain lunch" : "Paneer biryani for two", "Kuch meetha bhejo, 150 ke andar", "Track my last order"];
}

function Chat({ user, onCart, onOrder }: { user: User; onCart: () => void; onOrder: () => void }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [convId, setConvId] = useState<string | null>(localStorage.getItem("tg_conv"));
  const [speak, setSpeak] = useState(false);
  const [listening, setListening] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!convId) return;
    api<{ messages: { role: "user" | "assistant"; content: string }[] }>(`/api/chat/${convId}`)
      .then((c) => setTurns(c.messages.map((m) => ({ role: m.role, parts: [{ type: "text", text: m.content }] }))))
      .catch(() => { localStorage.removeItem("tg_conv"); setConvId(null); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [turns]);

  const updateLast = (fn: (t: Turn) => Turn) => setTurns((ts) => [...ts.slice(0, -1), fn(ts[ts.length - 1])]);

  async function send(text: string) {
    if (!text.trim() || busy) return;
    setInput("");
    setBusy(true);
    setTurns((ts) => [...ts, { role: "user", parts: [{ type: "text", text }] }, { role: "assistant", parts: [] }]);
    const ac = new AbortController();
    abortRef.current = ac;
    let finalText = "";
    try {
      for await (const ev of sse("/api/chat", { method: "POST", body: JSON.stringify({ message: text, conversation_id: convId ?? undefined }) }, ac.signal)) {
        if (ev.type === "conversation") { setConvId(ev.id); localStorage.setItem("tg_conv", ev.id); }
        else if (ev.type === "text") {
          finalText += ev.delta;
          updateLast((t) => {
            const parts = [...t.parts];
            const last = parts[parts.length - 1];
            if (last?.type === "text") parts[parts.length - 1] = { ...last, text: last.text + ev.delta };
            else parts.push({ type: "text", text: ev.delta });
            return { ...t, parts };
          });
        } else if (ev.type === "tool_call") {
          finalText = "";
          updateLast((t) => ({ ...t, parts: [...t.parts, { type: "tool", id: ev.id, name: ev.name, args: ev.args }] }));
        } else if (ev.type === "tool_result") {
          updateLast((t) => ({ ...t, parts: t.parts.map((p) => (p.type === "tool" && p.id === ev.id ? { ...p, result: ev.result, ok: ev.ok, blocked: ev.blocked, ms: ev.ms } : p)) }));
        } else if (ev.type === "cart") onCart();
        else if (ev.type === "order") {
          onOrder();
          updateLast((t) => ({ ...t, parts: [...t.parts, { type: "order", order: ev.order }] }));
        } else if (ev.type === "error") updateLast((t) => ({ ...t, parts: [...t.parts, { type: "error", text: ev.message }] }));
        else if (ev.type === "done") updateLast((t) => ({ ...t, meta: { tool_calls: ev.tool_calls, latency_ms: ev.latency_ms, cost_usd: ev.cost_usd } }));
      }
    } catch (e: any) {
      if (!ac.signal.aborted) updateLast((t) => ({ ...t, parts: [...t.parts, { type: "error", text: e.message }] }));
    } finally {
      setBusy(false);
      abortRef.current = null;
      if (speak && finalText && "speechSynthesis" in window) {
        const u = new SpeechSynthesisUtterance(finalText.replace(/[*#_`]/g, "").replace(/₹/g, "rupees "));
        u.lang = "en-IN";
        speechSynthesis.speak(u);
      }
    }
  }

  function listen() {
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) return alert("Voice input isn't supported in this browser (try Chrome).");
    const rec = new SR();
    rec.lang = "en-IN";
    rec.interimResults = false;
    rec.onresult = (e: any) => send(e.results[0][0].transcript);
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    setListening(true);
    rec.start();
  }

  return (
    <section className="chat">
      <div className="chat-head">
        <span className="muted small">Genie uses the same Twiggy MCP tools as Claude or Cursor. Tool calls are shown inline.</span>
        <div className="row">
          <label className="check small"><input type="checkbox" checked={speak} onChange={(e) => setSpeak(e.target.checked)} /> 🔊 Speak replies</label>
          <button className="ghost small" onClick={() => { abortRef.current?.abort(); setTurns([]); setConvId(null); localStorage.removeItem("tg_conv"); }}>New chat</button>
        </div>
      </div>
      <div className="messages">
        {turns.length === 0 && (
          <div className="empty">
            <h2>Hi{user.name ? ` ${user.name.split(" ")[0]}` : ""}! What are you craving?</h2>
            <p className="muted">I'll stick to your {user.diet} diet{user.allergens.length ? ` and avoid ${user.allergens.join(", ").replace(/_/g, " ")}` : ""}, and I won't order anything until you say yes.</p>
            <div className="suggest">{suggestions(user.diet).map((s) => <button key={s} onClick={() => send(s)}>{s}</button>)}</div>
          </div>
        )}
        {turns.map((t, i) => (
          <div key={i} className={`turn ${t.role}`}>
            {t.parts.map((p, j) => <PartView key={j} part={p} />)}
            {t.role === "assistant" && !t.parts.length && busy && i === turns.length - 1 && <div className="typing"><span /><span /><span /></div>}
            {t.meta && <div className="meta">{t.meta.tool_calls} tool calls · {(t.meta.latency_ms / 1000).toFixed(1)}s · ${t.meta.cost_usd.toFixed(4)}</div>}
          </div>
        ))}
        <div ref={endRef} />
      </div>
      <form className="composer" onSubmit={(e) => { e.preventDefault(); send(input); }}>
        <button type="button" className={`mic ${listening ? "on" : ""}`} title="Speak" onClick={listen}>🎤</button>
        <input value={input} onChange={(e) => setInput(e.target.value)} placeholder={busy ? "Genie is working…" : "e.g. spicy veg under ₹300, in 30 min, no peanuts"} disabled={busy} autoFocus />
        <button className="primary" disabled={busy || !input.trim()}>Send</button>
      </form>
    </section>
  );
}

function PartView({ part }: { part: Part }) {
  if (part.type === "text") return <div className="bubble"><Markdown text={part.text} /></div>;
  if (part.type === "error") return <div className="bubble error">⚠️ {part.text}</div>;
  if (part.type === "order") return <OrderTracker initial={part.order} />;
  return <ToolTrace part={part} />;
}

const TOOL_ICONS: Record<string, string> = { search_restaurants: "🔎", get_menu: "📋", add_to_cart: "➕", update_cart_item: "✏️", clear_cart: "🗑️", view_cart: "🛒", preview_order: "🧾", place_order: "✅", track_order: "🛵", cancel_order: "✖️", get_order_history: "🕘", get_profile: "👤" };

function ToolTrace({ part }: { part: Extract<Part, { type: "tool" }> }) {
  const [open, setOpen] = useState(false);
  const pending = part.result === undefined;
  const status = pending ? "running" : part.blocked ? "blocked" : part.ok ? "ok" : "error";
  const argStr = Object.entries(part.args || {}).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ");
  const summary = pending ? "" : summarise(part.name, part.result, part.ok);
  return (
    <div className={`tool ${status}`}>
      <button className="tool-head" onClick={() => setOpen(!open)}>
        <span>{TOOL_ICONS[part.name] ?? "🔧"}</span>
        <code>{part.name}</code>
        <span className="args">({argStr})</span>
        <span className="tool-status">{pending ? "…" : status === "ok" ? "✓" : status === "blocked" ? "⛔ blocked" : "✗"} {part.ms ? `${part.ms}ms` : ""}</span>
      </button>
      {summary && <div className="tool-sum">{summary}</div>}
      {open && <pre className="code">{JSON.stringify(part.result, null, 2)}</pre>}
    </div>
  );
}

function summarise(name: string, r: any, ok?: boolean): string {
  if (!r) return "";
  if (!ok || r.error) return `${r.error?.code ?? r.code ?? "error"}: ${r.error?.message ?? r.message ?? ""}`;
  if (name === "search_restaurants") return `${r.results.length} restaurants · ${r.applied_constraints.diet}${r.applied_constraints.allergens.length ? ", avoiding " + r.applied_constraints.allergens.join(", ") : ""}`;
  if (name === "get_menu") return `${r.restaurant.name}: ${r.items.filter((d: any) => d.allowed).length}/${r.items.length} dishes safe for you${r.restaurant.description_flagged ? " · ⚠️ instructions in description ignored" : ""}`;
  if (["add_to_cart", "update_cart_item", "view_cart", "clear_cart"].includes(name)) return `Cart: ${r.item_count} items · ₹${r.total}`;
  if (name === "preview_order") return `Preview ₹${r.total} · ETA ${r.eta_minutes} min · confirmation id issued`;
  if (name === "place_order" || name === "track_order" || name === "cancel_order") return `${r.order_id} · ${r.status}`;
  return "";
}

/** Tiny safe markdown: **bold**, bullet lists, line breaks. Builds React nodes (no innerHTML). */
function Markdown({ text }: { text: string }) {
  const lines = text.split("\n");
  const out: ReactNode[] = [];
  let list: ReactNode[] = [];
  const inline = (s: string) => s.split(/(\*\*[^*]+\*\*)/g).map((seg, i) => (seg.startsWith("**") && seg.endsWith("**") ? <b key={i}>{seg.slice(2, -2)}</b> : seg));
  const flush = () => { if (list.length) { out.push(<ul key={`l${out.length}`}>{list}</ul>); list = []; } };
  lines.forEach((l, i) => {
    const m = l.match(/^\s*(?:[-*•]|\d+\.)\s+(.*)$/);
    if (m) list.push(<li key={i}>{inline(m[1])}</li>);
    else {
      flush();
      const h = l.match(/^#{1,4}\s+(.*)$/);
      if (h) out.push(<div key={i} className="h">{inline(h[1])}</div>);
      else if (l.trim()) out.push(<p key={i}>{inline(l)}</p>);
    }
  });
  flush();
  return <>{out}</>;
}

// ---------------------------------------------------------------- Cart & orders

function CartPanel({ version, onChange }: { version: number; onChange: () => void }) {
  const [cart, setCart] = useState<Cart | null>(null);
  useEffect(() => { api<Cart>("/api/cart").then(setCart).catch(() => {}); }, [version]);
  const setQty = async (dish: string, q: number) => { await api(`/api/cart/items/${dish}`, { method: "PATCH", body: JSON.stringify({ quantity: q }) }).catch((e) => alert(e.message)); onChange(); };
  return (
    <div className="panel">
      <h3>🛒 Cart</h3>
      {!cart || !cart.items.length ? <p className="muted small">Empty. Ask Genie for something.</p> : (
        <>
          <div className="muted small">{cart.restaurant?.name} · {cart.restaurant?.cuisine}</div>
          <ul className="cart-items">
            {cart.items.map((i) => (
              <li key={i.dish_id}>
                <span className={`dot ${i.veg_type}`} />
                <span className="grow">{i.name}<br /><span className="muted small">₹{i.price} · {"🌶".repeat(Math.max(0, i.spice_level))}</span></span>
                <span className="qty">
                  <button onClick={() => setQty(i.dish_id, i.quantity - 1)}>−</button>{i.quantity}<button onClick={() => setQty(i.dish_id, i.quantity + 1)}>+</button>
                </span>
                <span className="price">₹{i.line_total}</span>
              </li>
            ))}
          </ul>
          <div className="total"><span>Total</span><b>₹{cart.total}</b></div>
          <div className="muted small">Delivery free · ETA ~{cart.eta_minutes} min</div>
          {cart.over_budget && <div className="warnbox">Over your ₹{cart.budget} budget</div>}
          {cart.total > 2000 && <div className="warnbox">Above ₹2,000: Genie will ask twice</div>}
          <p className="muted small">Ask Genie to place the order; it will show a preview first.</p>
        </>
      )}
    </div>
  );
}

function OrdersPanel({ version }: { version: number }) {
  const [orders, setOrders] = useState<Order[]>([]);
  useEffect(() => { api<{ orders: Order[] }>("/api/orders").then((r) => setOrders(r.orders)).catch(() => {}); }, [version]);
  if (!orders.length) return null;
  return (
    <div className="panel">
      <h3>📦 Orders</h3>
      {orders.slice(0, 5).map((o) => <OrderTracker key={o.order_id} initial={o} compact />)}
    </div>
  );
}

const STAGES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

/** G3: live status pushed from the server over SSE. */
function OrderTracker({ initial, compact }: { initial: Order; compact?: boolean }) {
  const [o, setO] = useState(initial);
  useEffect(() => {
    if (o.status === "DELIVERED" || o.status === "CANCELLED") return;
    const ac = new AbortController();
    (async () => {
      try { for await (const ev of sse(`/api/orders/${initial.order_id}/events`, { method: "GET" }, ac.signal)) setO(ev); } catch { /* closed */ }
    })();
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial.order_id]);
  const idx = STAGES.indexOf(o.status);
  return (
    <div className={`order ${compact ? "compact" : ""}`}>
      <div className="row between">
        <b>{o.restaurant.name}</b>
        <span className={`status s-${o.status}`}>{o.status.replace(/_/g, " ")}</span>
      </div>
      <div className="muted small">{o.order_id} · ₹{o.total}{o.status !== "DELIVERED" && o.status !== "CANCELLED" && o.eta_remaining_minutes != null ? ` · ~${o.eta_remaining_minutes} min` : ""}</div>
      {o.status !== "CANCELLED" && (
        <div className="stages">{STAGES.map((s, i) => <span key={s} className={i <= idx ? "done" : ""} title={s} />)}</div>
      )}
    </div>
  );
}
