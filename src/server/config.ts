import { existsSync, readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";

// Node 18 has no global WebCrypto; the MCP SDK expects one.
if (!(globalThis as any).crypto) (globalThis as any).crypto = webcrypto;

// Minimal .env loader (avoids a dependency). Real env vars win.
if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const num = (v: string | undefined, d: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  databaseUrl: process.env.DATABASE_URL || "",
  pgliteDir: process.env.PGLITE_DIR || ".pglite",
  port: num(process.env.PORT, 3000),
  llm: {
    baseUrl: (process.env.LLM_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/$/, ""),
    apiKey: process.env.LLM_API_KEY || "",
    model: process.env.LLM_MODEL || "openai/gpt-oss-120b",
    priceInPerM: num(process.env.LLM_PRICE_IN_PER_M, 0.15),
    priceOutPerM: num(process.env.LLM_PRICE_OUT_PER_M, 0.6),
  },
  simSecondsPerMinute: num(process.env.SIM_SECONDS_PER_MINUTE, 2),
  confirmationTtlSeconds: num(process.env.CONFIRMATION_TTL_SECONDS, 600),
  highValueThreshold: 2000,
  maxQuantityPerItem: 20,
  deliveryRadiusKm: 20,
  sessionTtlDays: 30,
};
