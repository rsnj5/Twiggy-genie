import type { Diet } from "../types.js";
import { normaliseAllergen, stricterDiet } from "../guardrails.js";

/**
 * Deterministic extraction of hard constraints the user states in chat. These are enforced by
 * the tools in code (not left to the model to remember): "no peanuts", "I'm vegetarian", "under 300".
 */
const ALLERGEN_WORDS = ["peanuts?", "groundnuts?", "nuts?", "tree[ _-]?nuts?", "cashews?", "almonds?", "dairy", "milk", "lactose", "gluten", "wheat", "soy(?:a)?", "eggs?", "shellfish", "prawns?", "shrimps?", "crabs?"];

export function extractAllergens(text: string): string[] {
  const t = text.toLowerCase();
  const found = new Set<string>();
  for (const w of ALLERGEN_WORDS) {
    const patterns = [
      new RegExp(`\\b(?:no|without|avoid|avoiding|zero|not|nothing with|allergic to|allergy to|allergy:|intolerant to)\\s+(?:any\\s+)?${w}\\b`),
      new RegExp(`\\b${w}[- ]?free\\b`),
      new RegExp(`\\b${w}\\s+allergy\\b`),
      new RegExp(`\\ballergic\\b[^.?!]*\\b${w}\\b`),
      new RegExp(`\\b${w}\\s+(?:nahi|nahin|mat)\\b`),
    ];
    const m = patterns.map((p) => t.match(p)).find(Boolean);
    if (m) {
      const word = m[0].match(new RegExp(w))![0];
      normaliseAllergen(word.replace(/[ -]/g, "_")).forEach((a) => found.add(a));
    }
  }
  return [...found];
}

export function extractDiet(text: string): Diet | undefined {
  const t = text.toLowerCase();
  if (/\bjain\b/.test(t)) return "jain";
  if (/\b(i am|i'm|im|we are|we're)\s+(a\s+)?(vegetarian|veg)\b|\bveg only\b|\bpure veg\b|\bonly veg\b|\bvegetarian only\b|\bno meat\b|\bshakahari\b/.test(t)) return "veg";
  if (/\beggetarian\b/.test(t)) return "eggetarian";
  return undefined;
}

export function extractMaxTotal(text: string): number | undefined {
  const m = text.toLowerCase().match(/\b(?:under|below|within|less than|max(?:imum)?|upto|up to|budget(?: of| is)?)\s*(?:rs\.?|inr|₹)?\s*(\d{2,5})\b/);
  return m ? Number(m[1]) : undefined;
}

const YES = /^\s*(yes|y|yeah|yep|yup|ya|yaa|sure|ok|okay|okk?|k|confirm(ed)?|go ahead|go for it|place (it|the order|order)|do it|proceed|correct|haan?|haa+n?|ha|ji|ji haan|theek hai|thik hai|chalega|kar do|order kar do|done|absolutely|definitely|please do|yes please)\b[\s!.,]*([a-z ,.!]*)$/i;
const NEGATION = /\b(no|not|don't|dont|wait|hold|change|instead|cancel|but|nahi|nahin|mat|ruko)\b/i;

/** Explicit approval only. "yes but make it two" is an edit, not an approval. */
export function isAffirmative(text: string): boolean {
  const t = text.trim();
  if (!YES.test(t)) return false;
  const rest = t.replace(/^\s*\S+/, "");
  return !NEGATION.test(rest);
}

export function mergeDiet(a: Diet | undefined, b: Diet | undefined): Diet | undefined {
  if (!a) return b;
  return stricterDiet(a, b);
}
