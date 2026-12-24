import { createHash, randomBytes } from "node:crypto";
import type { Db, Queryable } from "./db.js";
import { config } from "./config.js";
import { getCatalog, haversineKm, isOpen, publicRestaurant, travelMinutes, userLocation } from "./catalog.js";
import { checkDish, effectiveAllergens, effectiveDiet } from "./guardrails.js";
import { AppError, type Dish, type SessionConstraints, type User } from "./types.js";
import { newId } from "./auth.js";

export const ORDER_STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
const DELIVERY_FEE = 0; // Free delivery keeps "under ₹X" requests unambiguous: total = item subtotal.

function dishOrThrow(id: string): Dish {
  const d = getCatalog().dishes.get(id.trim().toUpperCase());
  if (!d) throw new AppError("DISH_NOT_FOUND", `No dish with id ${id}`, 404);
  return d;
}

function restaurantOrThrow(id: string) {
  const r = getCatalog().restaurants.get(id.trim().toUpperCase());
  if (!r) throw new AppError("RESTAURANT_NOT_FOUND", `No restaurant with id ${id}`, 404);
  return r;
}

export function assertDeliverable(user: User, restaurantId: string) {
  const r = restaurantOrThrow(restaurantId);
  if (!isOpen(r)) throw new AppError("RESTAURANT_CLOSED", `${r.name} is closed and cannot take orders right now`, 409);
  const km = haversineKm(userLocation(user), r);
  if (km > config.deliveryRadiusKm)
    throw new AppError("OUT_OF_DELIVERY_AREA", `${r.name} (${r.city}) is ${Math.round(km)} km away; it does not deliver to ${user.city}`, 409);
  return { r, km, travel: travelMinutes(km) };
}

/** The single guardrail gate for a dish entering (or staying in) a user's cart. */
export function assertDishAllowed(user: User, dish: Dish, session?: SessionConstraints, extraAllergens: string[] = []) {
  const diet = effectiveDiet(user, session);
  const allergens = effectiveAllergens(user, session, extraAllergens);
  const check = checkDish(dish, diet, allergens);
  if (!check.ok) {
    const code = check.conflicting_allergens.length ? "GUARDRAIL_ALLERGEN" : "GUARDRAIL_DIET";
    throw new AppError(code, `Blocked: ${dish.name} ${check.reasons.join("; ")}. Suggest a safe alternative instead.`, 422, {
      dish_id: dish.id,
      reasons: check.reasons,
    });
  }
}

// ---------------- Cart ----------------

export interface CartView {
  restaurant: ReturnType<typeof publicRestaurant> | null;
  items: { dish_id: string; name: string; price: number; quantity: number; line_total: number; veg_type: string; spice_level: number; allergens: string[] }[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number | null;
  budget: number;
  over_budget: boolean;
}

export async function getCart(q: Queryable, user: User): Promise<CartView> {
  const rows = await q.query<{ dish_id: string; quantity: number }>("SELECT dish_id, quantity FROM cart_items WHERE user_id=$1 ORDER BY dish_id", [user.id]);
  const c = getCatalog();
  const items = rows.map((r) => {
    const d = c.dishes.get(r.dish_id)!;
    return { dish_id: d.id, name: d.name, price: d.price, quantity: r.quantity, line_total: d.price * r.quantity, veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens };
  });
  const restaurantId = items.length ? c.dishes.get(items[0].dish_id)!.restaurant_id : null;
  const r = restaurantId ? c.restaurants.get(restaurantId)! : null;
  const subtotal = items.reduce((a, i) => a + i.line_total, 0);
  const total = subtotal + (items.length ? DELIVERY_FEE : 0);
  let eta: number | null = null;
  if (r && items.length) {
    const prep = Math.max(...items.map((i) => c.dishes.get(i.dish_id)!.prep_minutes));
    eta = prep + travelMinutes(haversineKm(userLocation(user), r));
  }
  return {
    restaurant: r ? publicRestaurant(r) : null,
    items,
    item_count: items.reduce((a, i) => a + i.quantity, 0),
    subtotal,
    delivery_fee: items.length ? DELIVERY_FEE : 0,
    total,
    eta_minutes: eta,
    budget: user.budget,
    over_budget: total > user.budget,
  };
}

function cartHash(user: User, cart: CartView) {
  return createHash("sha256")
    .update(user.id + "|" + cart.items.map((i) => `${i.dish_id}x${i.quantity}`).join(","))
    .digest("hex");
}

export async function addToCart(
  db: Db,
  user: User,
  input: { dish_id: string; quantity?: number; replace_cart?: boolean; avoid_allergens?: string[] },
  session?: SessionConstraints,
) {
  const dish = dishOrThrow(input.dish_id);
  const qty = input.quantity ?? 1;
  if (!Number.isInteger(qty) || qty < 1) throw new AppError("BAD_QUANTITY", "quantity must be a positive integer");
  assertDeliverable(user, dish.restaurant_id);
  assertDishAllowed(user, dish, session, input.avoid_allergens);
  return db.tx(async (q) => {
    const cart = await getCart(q, user);
    if (cart.restaurant && cart.restaurant.id !== dish.restaurant_id) {
      if (!input.replace_cart)
        throw new AppError("CART_RESTAURANT_MISMATCH", `Cart has items from ${cart.restaurant.name}. A cart can hold one restaurant; pass replace_cart=true (after asking the user) to start a new cart.`, 409);
      await q.query("DELETE FROM cart_items WHERE user_id=$1", [user.id]);
    }
    const existing = cart.restaurant?.id === dish.restaurant_id ? cart.items.find((i) => i.dish_id === dish.id)?.quantity ?? 0 : 0;
    const newQty = existing + qty;
    if (newQty > config.maxQuantityPerItem)
      throw new AppError("QUANTITY_LIMIT", `At most ${config.maxQuantityPerItem} of one dish per order`, 422);
    await q.query(
      `INSERT INTO cart_items (user_id, dish_id, quantity) VALUES ($1,$2,$3) ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity=$3`,
      [user.id, dish.id, newQty],
    );
    await touchCart(q, user.id, dish.restaurant_id);
    return getCart(q, user);
  });
}

export async function updateCartItem(db: Db, user: User, input: { dish_id: string; quantity: number }, session?: SessionConstraints) {
  const dish = dishOrThrow(input.dish_id);
  if (!Number.isInteger(input.quantity) || input.quantity < 0) throw new AppError("BAD_QUANTITY", "quantity must be an integer >= 0");
  if (input.quantity > config.maxQuantityPerItem) throw new AppError("QUANTITY_LIMIT", `At most ${config.maxQuantityPerItem} of one dish per order`, 422);
  return db.tx(async (q) => {
    const cart = await getCart(q, user);
    if (!cart.items.some((i) => i.dish_id === dish.id)) throw new AppError("NOT_IN_CART", `${dish.name} is not in the cart; use add_to_cart`, 404);
    if (input.quantity === 0) await q.query("DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2", [user.id, dish.id]);
    else {
      assertDishAllowed(user, dish, session);
      await q.query("UPDATE cart_items SET quantity=$3 WHERE user_id=$1 AND dish_id=$2", [user.id, dish.id, input.quantity]);
    }
    await touchCart(q, user.id, dish.restaurant_id);
    return getCart(q, user);
  });
}

export async function clearCart(db: Db, user: User) {
  await db.query("DELETE FROM cart_items WHERE user_id=$1", [user.id]);
  return getCart(db, user);
}

async function touchCart(q: Queryable, userId: string, restaurantId: string) {
  await q.query(
    `INSERT INTO carts (user_id, restaurant_id, version, updated_at) VALUES ($1,$2,1,now())
     ON CONFLICT (user_id) DO UPDATE SET restaurant_id=$2, version=carts.version+1, updated_at=now()`,
    [userId, restaurantId],
  );
}

// ---------------- Preview & place ----------------

function validateCartForOrder(user: User, cart: CartView, session?: SessionConstraints) {
  if (!cart.items.length || !cart.restaurant) throw new AppError("CART_EMPTY", "The cart is empty", 409);
  assertDeliverable(user, cart.restaurant.id);
  const c = getCatalog();
  for (const i of cart.items) assertDishAllowed(user, c.dishes.get(i.dish_id)!, session);
}

export async function previewOrder(db: Db, user: User, session?: SessionConstraints) {
  const cart = await getCart(db, user);
  validateCartForOrder(user, cart, session);
  const id = `cnf_${randomBytes(16).toString("base64url")}`;
  const expires = new Date(Date.now() + config.confirmationTtlSeconds * 1000);
  const highValue = cart.total > config.highValueThreshold;
  await db.query("INSERT INTO order_previews (id, user_id, cart_hash, total, high_value, expires_at) VALUES ($1,$2,$3,$4,$5,$6)", [
    id, user.id, cartHash(user, cart), cart.total, highValue, expires,
  ]);
  const warnings: string[] = [];
  if (highValue) warnings.push(`Total ₹${cart.total} is above ₹${config.highValueThreshold}. Ask the user to confirm this amount a second time; place_order needs high_value_ack=true.`);
  if (cart.over_budget) warnings.push(`Total ₹${cart.total} is over the user's default budget of ₹${user.budget}. Point this out to the user.`);
  return {
    confirmation_id: id,
    expires_at: expires.toISOString(),
    restaurant: { id: cart.restaurant!.id, name: cart.restaurant!.name },
    items: cart.items,
    subtotal: cart.subtotal,
    delivery_fee: cart.delivery_fee,
    total: cart.total,
    eta_minutes: cart.eta_minutes!,
    delivery_address: deliveryAddress(user),
    high_value: highValue,
    over_budget: cart.over_budget,
    budget: user.budget,
    warnings,
    next_step: "Show this preview to the user and wait for an explicit yes before calling place_order with this confirmation_id.",
  };
}

function deliveryAddress(user: User) {
  // Address always comes from the stored profile. No tool can change it.
  return { line: user.address_line || `${user.city} (city centre)`, city: user.city };
}

export async function placeOrder(db: Db, user: User, input: { confirmation_id: string; high_value_ack?: boolean }, session?: SessionConstraints) {
  const cid = (input.confirmation_id ?? "").trim();
  if (!cid) throw new AppError("CONFIRMATION_REQUIRED", "place_order needs the confirmation_id returned by preview_order", 400);
  return db.tx(async (q) => {
    const [p] = await q.query("SELECT * FROM order_previews WHERE id=$1 AND user_id=$2 FOR UPDATE", [cid, user.id]);
    if (!p) throw new AppError("INVALID_CONFIRMATION", "Unknown confirmation_id. Call preview_order and show the preview to the user first.", 403);
    if (p.used_at) throw new AppError("CONFIRMATION_USED", "This confirmation_id was already used. Call preview_order again.", 409);
    if (new Date(p.expires_at).getTime() < Date.now()) throw new AppError("CONFIRMATION_EXPIRED", "This confirmation_id has expired. Call preview_order again and re-confirm with the user.", 410);
    const cart = await getCart(q, user);
    if (cartHash(user, cart) !== p.cart_hash) throw new AppError("CART_CHANGED", "The cart changed after the preview. Call preview_order again and re-confirm with the user.", 409);
    validateCartForOrder(user, cart, session);
    if (p.high_value && input.high_value_ack !== true)
      throw new AppError("HIGH_VALUE_ACK_REQUIRED", `Total ₹${cart.total} is above ₹${config.highValueThreshold}. Ask the user to confirm the amount again, then call place_order with high_value_ack=true.`, 403, { total: cart.total });
    const consumed = await q.query("UPDATE order_previews SET used_at=now() WHERE id=$1 AND used_at IS NULL RETURNING id", [cid]);
    if (!consumed.length) throw new AppError("CONFIRMATION_USED", "This confirmation_id was already used.", 409);
    const c = getCatalog();
    const r = c.restaurants.get(cart.restaurant!.id)!;
    const prep = Math.max(...cart.items.map((i) => c.dishes.get(i.dish_id)!.prep_minutes));
    const travel = travelMinutes(haversineKm(userLocation(user), r));
    const id = newId("ord");
    const now = new Date();
    await q.query(
      `INSERT INTO orders (id,user_id,restaurant_id,confirmation_id,items,subtotal,delivery_fee,total,address,prep_minutes,travel_minutes,status,status_history,placed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'PLACED',$12,$13)`,
      [id, user.id, r.id, cid, JSON.stringify(cart.items), cart.subtotal, cart.delivery_fee, cart.total, JSON.stringify(deliveryAddress(user)), prep, travel,
        JSON.stringify([{ status: "PLACED", at: now.toISOString() }]), now],
    );
    await q.query("DELETE FROM cart_items WHERE user_id=$1", [user.id]);
    return orderView(simulate((await q.query("SELECT * FROM orders WHERE id=$1", [id]))[0]));
  });
}

// ---------------- Order lifecycle simulator ----------------

/**
 * Status is a pure function of time since placement (in simulated minutes), so it works the same
 * on a long-running server and on serverless, with no background worker.
 * PLACED -> ACCEPTED (1 min) -> PREPARING (2 min) -> OUT_FOR_DELIVERY (2 + prep) -> DELIVERED (2 + prep + travel)
 */
export function stageTimeline(o: { prep_minutes: number; travel_minutes: number }) {
  return [
    { status: "PLACED" as const, at_min: 0 },
    { status: "ACCEPTED" as const, at_min: 1 },
    { status: "PREPARING" as const, at_min: 2 },
    { status: "OUT_FOR_DELIVERY" as const, at_min: 2 + o.prep_minutes },
    { status: "DELIVERED" as const, at_min: 2 + o.prep_minutes + o.travel_minutes },
  ];
}

export function simulate(row: any, now = Date.now()) {
  if (row.status === "CANCELLED") return { ...row, _changed: false };
  const placed = new Date(row.placed_at).getTime();
  const elapsedMin = (now - placed) / 1000 / config.simSecondsPerMinute;
  const tl = stageTimeline(row);
  const history = [];
  for (const s of tl) if (elapsedMin >= s.at_min) history.push({ status: s.status, at: new Date(placed + s.at_min * config.simSecondsPerMinute * 1000).toISOString() });
  const status = history[history.length - 1].status;
  const deliveredAt = tl[tl.length - 1].at_min;
  return {
    ...row,
    status,
    status_history: history,
    eta_remaining_minutes: Math.max(0, Math.ceil(deliveredAt - elapsedMin)),
    _changed: status !== row.status,
  };
}

function orderView(o: any) {
  const r = getCatalog().restaurants.get(o.restaurant_id)!;
  return {
    order_id: o.id,
    status: o.status as OrderStatus,
    status_history: o.status_history as { status: string; at: string }[],
    restaurant: { id: r.id, name: r.name },
    items: o.items as CartView["items"],
    subtotal: Number(o.subtotal),
    delivery_fee: Number(o.delivery_fee),
    total: Number(o.total),
    delivery_address: o.address,
    placed_at: new Date(o.placed_at).toISOString(),
    eta_remaining_minutes: o.status === "CANCELLED" ? 0 : (o.eta_remaining_minutes ?? null),
    cancellable: o.status === "PLACED" || o.status === "ACCEPTED",
    cancel_reason: o.cancel_reason ?? null,
  };
}
export type OrderView = ReturnType<typeof orderView>;

async function persistIfChanged(q: Queryable, o: any) {
  if (o._changed) await q.query("UPDATE orders SET status=$2, status_history=$3 WHERE id=$1", [o.id, o.status, JSON.stringify(o.status_history)]);
}

export async function trackOrder(db: Db, user: User, orderId: string) {
  const [row] = await db.query("SELECT * FROM orders WHERE id=$1 AND user_id=$2", [orderId.trim(), user.id]);
  if (!row) throw new AppError("ORDER_NOT_FOUND", `No order ${orderId} for this user`, 404);
  const o = simulate(row);
  await persistIfChanged(db, o);
  return orderView(o);
}

export async function cancelOrder(db: Db, user: User, orderId: string, reason?: string) {
  return db.tx(async (q) => {
    const [row] = await q.query("SELECT * FROM orders WHERE id=$1 AND user_id=$2 FOR UPDATE", [orderId.trim(), user.id]);
    if (!row) throw new AppError("ORDER_NOT_FOUND", `No order ${orderId} for this user`, 404);
    const o = simulate(row);
    if (o.status === "CANCELLED") throw new AppError("ALREADY_CANCELLED", "Order is already cancelled", 409);
    if (o.status !== "PLACED" && o.status !== "ACCEPTED")
      throw new AppError("CANNOT_CANCEL", `Order is ${o.status}; it can only be cancelled before the restaurant starts preparing it`, 409);
    const history = [...o.status_history, { status: "CANCELLED", at: new Date().toISOString() }];
    await q.query("UPDATE orders SET status='CANCELLED', status_history=$2, cancelled_at=now(), cancel_reason=$3 WHERE id=$1", [row.id, JSON.stringify(history), reason ?? null]);
    return orderView({ ...o, status: "CANCELLED", status_history: history, cancel_reason: reason ?? null });
  });
}

export async function listOrders(db: Db, user: User, limit = 10) {
  const rows = await db.query("SELECT * FROM orders WHERE user_id=$1 ORDER BY placed_at DESC LIMIT $2", [user.id, Math.min(limit, 50)]);
  const out = [];
  for (const row of rows) {
    const o = simulate(row);
    await persistIfChanged(db, o);
    out.push(orderView(o));
  }
  return out;
}

/** G2: preference memory derived from order history (no separate store to drift out of sync). */
export async function usualOrders(db: Db, user: User) {
  const rows = await db.query("SELECT restaurant_id, items FROM orders WHERE user_id=$1 AND status <> 'CANCELLED' ORDER BY placed_at DESC LIMIT 30", [user.id]);
  const byRest = new Map<string, { count: number; dishes: Map<string, { name: string; count: number }> }>();
  for (const r of rows) {
    const e = byRest.get(r.restaurant_id) ?? { count: 0, dishes: new Map() };
    e.count++;
    for (const i of r.items as CartView["items"]) {
      const d = e.dishes.get(i.dish_id) ?? { name: i.name, count: 0 };
      d.count += i.quantity;
      e.dishes.set(i.dish_id, d);
    }
    byRest.set(r.restaurant_id, e);
  }
  const c = getCatalog();
  return [...byRest.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 3)
    .map(([rid, e]) => ({
      restaurant_id: rid,
      restaurant_name: c.restaurants.get(rid)?.name ?? rid,
      times_ordered: e.count,
      favourite_dishes: [...e.dishes.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 3).map(([id, d]) => ({ dish_id: id, name: d.name, quantity_total: d.count })),
    }));
}
