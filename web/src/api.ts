export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export interface User { id: string; email: string; name: string; address_line: string; city: string; diet: Diet; allergens: string[]; budget: number }
export interface CartItem { dish_id: string; name: string; price: number; quantity: number; line_total: number; veg_type: string; spice_level: number; allergens: string[] }
export interface Cart { restaurant: { id: string; name: string; cuisine: string } | null; items: CartItem[]; item_count: number; subtotal: number; delivery_fee: number; total: number; eta_minutes: number | null; budget: number; over_budget: boolean }
export interface Order { order_id: string; status: string; status_history: { status: string; at: string }[]; restaurant: { id: string; name: string }; items: CartItem[]; total: number; placed_at: string; eta_remaining_minutes: number | null; cancellable: boolean }

export const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
export const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"];
export const DIETS: Diet[] = ["veg", "jain", "eggetarian", "nonveg"];

let token = localStorage.getItem("tg_token") || "";
export const getToken = () => token;
export function setToken(t: string) {
  token = t;
  if (t) localStorage.setItem("tg_token", t);
  else localStorage.removeItem("tg_token");
}

export async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers || {}) },
  }).catch(() => {
    throw new Error("Can't reach the Twiggy server. Check that it's running and reload the page.");
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message || `HTTP ${res.status}`);
  return body as T;
}

/** POST/GET that returns a text/event-stream; yields parsed `data:` JSON events. */
export async function* sse(path: string, init: RequestInit = {}, signal?: AbortSignal): AsyncGenerator<any> {
  const res = await fetch(path, {
    ...init,
    signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(init.headers || {}) },
  });
  if (!res.ok || !res.body) {
    const b = await res.json().catch(() => ({}));
    throw new Error(b?.error?.message || `HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of chunk.split("\n")) if (line.startsWith("data: ")) yield JSON.parse(line.slice(6));
    }
  }
}
