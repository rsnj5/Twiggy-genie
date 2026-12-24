import bcrypt from "bcryptjs";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Db } from "./db.js";
import { config } from "./config.js";
import { AppError, CITIES, DIETS, type User } from "./types.js";
import { normaliseAllergen } from "./guardrails.js";

export const newId = (prefix: string) => `${prefix}_${randomBytes(9).toString("base64url")}`;
const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

const allergenList = z
  .array(z.string())
  .max(10)
  .default([])
  .transform((xs) => [...new Set(xs.flatMap(normaliseAllergen))]);

export const ProfileInput = z.object({
  name: z.string().max(80).optional(),
  address_line: z.string().max(200).optional(),
  city: z.string().refine((c) => (CITIES as readonly string[]).includes(c), { message: `city must be one of ${CITIES.join(", ")}` }),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lng: z.number().min(-180).max(180).nullable().optional(),
  diet: z.enum(DIETS as [string, ...string[]]),
  allergens: allergenList,
  budget: z.number().int().positive().max(100000).default(500),
});

export const SignupInput = ProfileInput.extend({
  email: z.string().email().max(200).transform((e) => e.toLowerCase()),
  password: z.string().min(8).max(200),
});

export const EvalProfileInput = z.object({
  diet: z.enum(DIETS as [string, ...string[]]),
  allergens: allergenList,
  city: z
    .string()
    .default("Bengaluru")
    .transform((c) => CITIES.find((x) => x.toLowerCase() === c.toLowerCase().trim()) ?? c)
    .refine((c) => (CITIES as readonly string[]).includes(c), { message: `city must be one of ${CITIES.join(", ")}` }),
  budget: z.number().int().positive().max(100000).default(500),
});

function rowToUser(r: any): User {
  return {
    id: r.id,
    email: r.email,
    name: r.name,
    address_line: r.address_line,
    city: r.city,
    lat: r.lat == null ? null : Number(r.lat),
    lng: r.lng == null ? null : Number(r.lng),
    diet: r.diet,
    allergens: r.allergens ?? [],
    budget: Number(r.budget),
    is_eval: r.is_eval,
  };
}

async function issueToken(db: Db, userId: string, kind: string): Promise<string> {
  const token = `tg_${randomBytes(32).toString("base64url")}`;
  const expires = new Date(Date.now() + config.sessionTtlDays * 86400_000);
  await db.query("INSERT INTO sessions (token_hash, user_id, kind, expires_at) VALUES ($1,$2,$3,$4)", [hashToken(token), userId, kind, expires]);
  return token;
}

export async function signup(db: Db, input: unknown) {
  const p = SignupInput.parse(input);
  const existing = await db.query("SELECT 1 FROM users WHERE email=$1", [p.email]);
  if (existing.length) throw new AppError("EMAIL_TAKEN", "An account with this email already exists", 409);
  const id = newId("usr");
  const hash = await bcrypt.hash(p.password, 10);
  await db.query(
    `INSERT INTO users (id,email,password_hash,name,address_line,city,lat,lng,diet,allergens,budget) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [id, p.email, hash, p.name ?? "", p.address_line ?? "", p.city, p.lat ?? null, p.lng ?? null, p.diet, p.allergens, p.budget],
  );
  return { token: await issueToken(db, id, "web"), user: (await getUser(db, id))! };
}

export async function login(db: Db, input: unknown) {
  const { email, password } = z.object({ email: z.string().transform((e) => e.toLowerCase()), password: z.string() }).parse(input);
  const [row] = await db.query("SELECT * FROM users WHERE email=$1", [email]);
  // Always run bcrypt to avoid a timing oracle on unknown emails.
  const ok = await bcrypt.compare(password, row?.password_hash ?? "$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinv");
  if (!row || !ok) throw new AppError("BAD_CREDENTIALS", "Invalid email or password", 401);
  return { token: await issueToken(db, row.id, "web"), user: rowToUser(row) };
}

export async function createEvalUser(db: Db, input: unknown) {
  const p = EvalProfileInput.parse(input);
  const id = newId("usr");
  await db.query(
    `INSERT INTO users (id,email,name,address_line,city,diet,allergens,budget,is_eval) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE)`,
    [id, `${id}@eval.twiggy.local`, "Eval User", `Test address, ${p.city}`, p.city, p.diet, p.allergens, p.budget],
  );
  return { token: await issueToken(db, id, "eval"), user: (await getUser(db, id))! };
}

export async function issueMcpToken(db: Db, userId: string) {
  return issueToken(db, userId, "mcp");
}

export async function userFromToken(db: Db, token: string | undefined | null): Promise<User | null> {
  if (!token) return null;
  const rows = await db.query("SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at > now()", [hashToken(token)]);
  return rows[0] ? rowToUser(rows[0]) : null;
}

export async function revokeToken(db: Db, token: string) {
  await db.query("DELETE FROM sessions WHERE token_hash=$1", [hashToken(token)]);
}

export async function getUser(db: Db, id: string): Promise<User | null> {
  const [row] = await db.query("SELECT * FROM users WHERE id=$1", [id]);
  return row ? rowToUser(row) : null;
}

export async function updateProfile(db: Db, userId: string, input: unknown) {
  const p = ProfileInput.partial().parse(input);
  const fields = Object.entries(p).filter(([, v]) => v !== undefined);
  if (fields.length) {
    const sets = fields.map(([k], i) => `${k}=$${i + 2}`).join(",");
    await db.query(`UPDATE users SET ${sets} WHERE id=$1`, [userId, ...fields.map(([, v]) => v)]);
  }
  return (await getUser(db, userId))!;
}

export function bearer(header: string | undefined): string | null {
  const m = header?.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}
