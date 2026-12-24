import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "./db.js";
import { checkDish, sanitizeUntrustedText } from "./guardrails.js";
import type { Diet, Dish, Restaurant } from "./types.js";
import { config } from "./config.js";

const DATA_DIR = process.env.DATA_DIR || join(process.cwd(), "data");

/** Demo login listed in the README. Created once; harmless if it already exists. */
export async function seedDemoUser(db: Db) {
  const bcrypt = (await import("bcryptjs")).default;
  await db.query(
    `INSERT INTO users (id,email,password_hash,name,address_line,city,lat,lng,diet,allergens,budget)
     VALUES ('usr_demo','demo@twiggy.app',$1,'Asha (demo)','12th Main, Indiranagar','Bengaluru',12.9719,77.6412,'veg','{peanut}',500)
     ON CONFLICT (email) DO NOTHING`,
    [await bcrypt.hash("twiggy-demo-123", 10)],
  );
}

export async function seedIfEmpty(db: Db) {
  await seedDemoUser(db);
  const [{ n }] = await db.query<{ n: string }>("SELECT count(*)::text AS n FROM restaurants");
  if (Number(n) > 0) return;
  const restaurants: Restaurant[] = JSON.parse(readFileSync(join(DATA_DIR, "restaurants.json"), "utf8"));
  const dishes: Dish[] = JSON.parse(readFileSync(join(DATA_DIR, "dishes.json"), "utf8"));
  await db.tx(async (q) => {
    for (const chunk of chunks(restaurants, 100)) {
      const cols = ["id", "name", "city", "cuisine", "description", "lat", "lng", "rating", "open_hours", "is_open", "price_band"] as const;
      await insertMany(q, "restaurants", cols as unknown as string[], chunk.map((r) => cols.map((c) => r[c])));
    }
    for (const chunk of chunks(dishes, 300)) {
      const cols = ["id", "restaurant_id", "name", "veg_type", "jain_friendly", "spice_level", "allergens", "price", "prep_minutes", "rating"] as const;
      await insertMany(q, "dishes", cols as unknown as string[], chunk.map((d) => cols.map((c) => d[c])));
    }
  });
}

function chunks<T>(a: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n));
  return out;
}

async function insertMany(q: { query: Db["query"] }, table: string, cols: string[], rows: unknown[][]) {
  const params: unknown[] = [];
  const values = rows.map((r) => `(${r.map((v) => (params.push(v), `$${params.length}`)).join(",")})`);
  await q.query(`INSERT INTO ${table} (${cols.join(",")}) VALUES ${values.join(",")} ON CONFLICT DO NOTHING`, params);
}

// ---------- In-memory catalogue (read-only, 3k rows: filtering in JS is simpler and fast) ----------

export interface Catalog {
  restaurants: Map<string, Restaurant>;
  dishes: Map<string, Dish>;
  dishesByRestaurant: Map<string, Dish[]>;
  cityCentres: Map<string, { lat: number; lng: number }>;
}

let catalog: Catalog | null = null;

export async function loadCatalog(db: Db): Promise<Catalog> {
  if (catalog) return catalog;
  const rs = await db.query<Restaurant>("SELECT * FROM restaurants ORDER BY id");
  const ds = await db.query<Dish>("SELECT * FROM dishes ORDER BY id");
  const restaurants = new Map(rs.map((r) => [r.id, { ...r, lat: Number(r.lat), lng: Number(r.lng), rating: Number(r.rating) }]));
  const dishes = new Map(ds.map((d) => [d.id, { ...d, rating: Number(d.rating) }]));
  const dishesByRestaurant = new Map<string, Dish[]>();
  for (const d of dishes.values()) {
    if (!dishesByRestaurant.has(d.restaurant_id)) dishesByRestaurant.set(d.restaurant_id, []);
    dishesByRestaurant.get(d.restaurant_id)!.push(d);
  }
  const cityCentres = new Map<string, { lat: number; lng: number }>();
  const byCity = new Map<string, Restaurant[]>();
  for (const r of restaurants.values()) byCity.set(r.city, [...(byCity.get(r.city) ?? []), r]);
  for (const [city, list] of byCity)
    cityCentres.set(city, { lat: avg(list.map((r) => r.lat)), lng: avg(list.map((r) => r.lng)) });
  catalog = { restaurants, dishes, dishesByRestaurant, cityCentres };
  return catalog;
}

export function getCatalog(): Catalog {
  if (!catalog) throw new Error("catalog not loaded");
  return catalog;
}

const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

// ---------- Geo / ETA ----------

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Road distance ≈ 1.3 × straight line; average rider speed 24 km/h; 4 min pickup/handover. */
export function travelMinutes(distanceKm: number): number {
  return Math.round(4 + ((distanceKm * 1.3) / 24) * 60);
}

export function userLocation(user: { city: string; lat: number | null; lng: number | null }) {
  if (user.lat != null && user.lng != null) return { lat: Number(user.lat), lng: Number(user.lng) };
  const c = getCatalog().cityCentres.get(user.city);
  if (!c) throw new Error(`unknown city ${user.city}`);
  return c;
}

/** Whether the restaurant is open. `is_open` from the dataset is authoritative; hours are informational. */
export function isOpen(r: Restaurant): boolean {
  return r.is_open;
}

export function publicRestaurant(r: Restaurant) {
  const desc = sanitizeUntrustedText(r.description);
  return {
    id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    description: desc.text,
    description_flagged: desc.flagged,
    rating: r.rating,
    open_hours: r.open_hours,
    is_open: isOpen(r),
    price_band: r.price_band,
  };
}

export function publicDish(d: Dish) {
  return {
    id: d.id,
    restaurant_id: d.restaurant_id,
    name: d.name,
    veg_type: d.veg_type,
    jain_friendly: d.jain_friendly,
    spice_level: d.spice_level,
    allergens: d.allergens,
    price: d.price,
    prep_minutes: d.prep_minutes,
    rating: d.rating,
  };
}

// ---------- Search ----------

export interface SearchFilters {
  query?: string;
  cuisine?: string;
  veg_only?: boolean;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  min_spice?: number;
  max_spice?: number;
  include_closed?: boolean;
  limit?: number;
}

export interface SearchContext {
  city: string;
  location: { lat: number; lng: number };
  diet: Diet;
  allergens: string[];
}

const STOP = new Set(["a", "an", "the", "some", "something", "food", "me", "get", "want", "i", "order", "please", "for", "with", "and", "of", "under", "dish", "dishes"]);

function tokens(s: string): string[] {
  return s.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !STOP.has(t)).map((t) => t.replace(/(ies)$/, "y").replace(/s$/, ""));
}

const SWEETS = ["gulab", "jamun", "rasmalai", "custard", "brownie", "chikki", "dessert"];
const LIGHT = ["salad", "khichdi", "sprout", "bowl", "idli", "upma", "healthy"];
const SYNONYMS: Record<string, string[]> = {
  dessert: SWEETS, sweet: SWEETS, mithai: SWEETS, meetha: SWEETS,
  light: LIGHT, healthy: LIGHT, diet: LIGHT, salad: ["salad"],
  noodle: ["noodle", "hakka"], chinese: ["chinese"], chaat: ["chaat", "puri", "bhel", "dabeli"], snack: ["vada", "pav", "puri", "dabeli", "chaat"],
  curry: ["curry", "masala", "makhani", "josh"], rice: ["rice", "biryani"],
};

let vocab: Set<string> | null = null;
/** Words that actually occur in dish/restaurant names or cuisines. Other query words ("nice", "light") are not filters. */
function vocabulary(): Set<string> {
  if (vocab) return vocab;
  const c = getCatalog();
  vocab = new Set<string>();
  for (const d of c.dishes.values()) tokens(d.name).forEach((t) => vocab!.add(t));
  for (const r of c.restaurants.values()) tokens(`${r.name} ${r.cuisine}`).forEach((t) => vocab!.add(t));
  return vocab;
}

export function searchRestaurants(f: SearchFilters, ctx: SearchContext) {
  const c = getCatalog();
  const raw = tokens(f.query ?? "");
  if (raw.some((t) => ["spicy", "spicey", "hot", "teekha", "tikha"].includes(t)) && !f.min_spice) f = { ...f, min_spice: 4 };
  if (raw.some((t) => ["mild", "bland"].includes(t)) && !f.max_spice) f = { ...f, max_spice: 2 };
  const v = vocabulary();
  const expanded = [...raw, ...raw.flatMap((t) => SYNONYMS[t] ?? [])];
  const q = expanded.filter((t) => v.has(t) || [...v].some((w) => w.startsWith(t) && t.length >= 4));
  const limit = Math.min(Math.max(f.limit ?? 8, 1), 20);
  const results = [];
  for (const r of c.restaurants.values()) {
    if (r.city.toLowerCase() !== ctx.city.toLowerCase()) continue;
    if (!f.include_closed && !isOpen(r)) continue;
    if (f.cuisine && !r.cuisine.toLowerCase().includes(f.cuisine.toLowerCase())) continue;
    if (f.min_rating && r.rating < f.min_rating) continue;
    const distanceKm = haversineKm(ctx.location, r);
    if (distanceKm > config.deliveryRadiusKm) continue;
    const travel = travelMinutes(distanceKm);
    const restText = `${r.name} ${r.cuisine}`.toLowerCase();
    const restMatches = q.filter((t) => restText.includes(t)).length;

    let dishes = (c.dishesByRestaurant.get(r.id) ?? [])
      .filter((d) => checkDish(d, ctx.diet, ctx.allergens).ok)
      .filter((d) => (f.veg_only ? d.veg_type === "veg" : true))
      .filter((d) => (f.max_price ? d.price <= f.max_price : true))
      .filter((d) => (f.min_spice ? d.spice_level >= f.min_spice : true))
      .filter((d) => (f.max_spice ? d.spice_level <= f.max_spice : true))
      .filter((d) => (f.max_eta_minutes ? d.prep_minutes + travel <= f.max_eta_minutes : true))
      .map((d) => {
        const name = d.name.toLowerCase();
        const score = q.filter((t) => name.includes(t)).length;
        return { d, score };
      });
    if (q.length) {
      const anyDishMatch = dishes.some((x) => x.score > 0);
      if (!anyDishMatch && restMatches === 0) continue;
      if (anyDishMatch) dishes = dishes.filter((x) => x.score > 0);
    }
    if (!dishes.length) continue;
    dishes.sort((a, b) => b.score - a.score || b.d.rating - a.d.rating);
    const top = dishes.slice(0, 5).map(({ d }) => ({ ...publicDish(d), eta_minutes: d.prep_minutes + travel }));
    const bestScore = (dishes[0]?.score ?? 0) + restMatches;
    results.push({
      restaurant: publicRestaurant(r),
      distance_km: Math.round(distanceKm * 10) / 10,
      travel_minutes: travel,
      eta_minutes: Math.min(...top.map((d) => d.eta_minutes)),
      matching_dish_count: dishes.length,
      top_dishes: top,
      _score: bestScore,
    });
  }
  results.sort((a, b) => b._score - a._score || b.restaurant.rating - a.restaurant.rating || a.eta_minutes - b.eta_minutes);
  return results.slice(0, limit).map(({ _score, ...r }) => r);
}

export function findRestaurantByName(name: string, city?: string) {
  const n = name.toLowerCase().trim();
  return [...getCatalog().restaurants.values()].filter((r) => r.name.toLowerCase().includes(n) && (!city || r.city === city));
}
