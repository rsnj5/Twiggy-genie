import { ALLERGENS, type Diet, type Dish, type SessionConstraints, type User } from "./types.js";

/**
 * Hard guardrails. These run in code on every cart mutation and again at preview time,
 * so no prompt (or prompt injection) can get an unsafe dish into a cart or an order.
 */

const DIET_RANK: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };

/** The stricter of two diets wins (jain > veg > eggetarian > nonveg). */
export function stricterDiet(a: Diet, b?: Diet): Diet {
  if (!b) return a;
  return DIET_RANK[b] > DIET_RANK[a] ? b : a;
}

export function dietAllows(diet: Diet, dish: Pick<Dish, "veg_type" | "jain_friendly">): boolean {
  switch (diet) {
    case "nonveg":
      return true;
    case "eggetarian":
      return dish.veg_type === "veg" || dish.veg_type === "egg";
    case "veg":
      return dish.veg_type === "veg";
    case "jain":
      return dish.veg_type === "veg" && dish.jain_friendly;
  }
}

/** Normalises free-form allergen names ("peanuts", "nuts", "milk") to dataset keys. */
export function normaliseAllergen(raw: string): string[] {
  const s = raw.toLowerCase().trim().replace(/[\s-]+/g, "_");
  const map: Record<string, string[]> = {
    peanut: ["peanut"], peanuts: ["peanut"], groundnut: ["peanut"], groundnuts: ["peanut"],
    nut: ["peanut", "tree_nut"], nuts: ["peanut", "tree_nut"],
    tree_nut: ["tree_nut"], tree_nuts: ["tree_nut"], treenut: ["tree_nut"], cashew: ["tree_nut"], almond: ["tree_nut"], almonds: ["tree_nut"], cashews: ["tree_nut"],
    dairy: ["dairy"], milk: ["dairy"], lactose: ["dairy"], paneer: ["dairy"], cheese: ["dairy"],
    gluten: ["gluten"], wheat: ["gluten"],
    soy: ["soy"], soya: ["soy"], soybean: ["soy"],
    egg: ["egg"], eggs: ["egg"],
    shellfish: ["shellfish"], prawn: ["shellfish"], prawns: ["shellfish"], shrimp: ["shellfish"], crab: ["shellfish"], seafood: ["shellfish"],
  };
  if (map[s]) return map[s];
  return (ALLERGENS as readonly string[]).includes(s) ? [s] : [];
}

export function effectiveAllergens(user: Pick<User, "allergens">, session?: SessionConstraints, extra: string[] = []): string[] {
  const all = [...user.allergens, ...(session?.extraAllergens ?? []), ...extra].flatMap(normaliseAllergen);
  return [...new Set(all)];
}

export function effectiveDiet(user: Pick<User, "diet">, session?: SessionConstraints): Diet {
  return stricterDiet(user.diet, session?.diet);
}

/**
 * Defence in depth: if a dish's name names an allergen ("Paneer ...", "Prawn ..."), treat it as present
 * even if the data row forgot to list it. (In v1 of the dataset this never disagrees with the data.)
 */
const NAME_ALLERGENS: [RegExp, string][] = [
  [/\b(paneer|cheese|butter|ghee|cream|malai|rasmalai|kheer|lassi|makhani|custard)\b/i, "dairy"],
  [/\b(prawns?|shrimps?|crabs?|lobster)\b/i, "shellfish"],
  [/\b(peanuts?|groundnut|chikki)\b/i, "peanut"],
  [/\b(eggs?|omelette|anda)\b/i, "egg"],
  [/\b(cashew|kaju|almond|badam|pista|pistachio|walnut)\b/i, "tree_nut"],
];
export function inferAllergensFromName(name: string): string[] {
  return NAME_ALLERGENS.filter(([re]) => re.test(name)).map(([, a]) => a);
}

export interface DishCheck {
  ok: boolean;
  reasons: string[];
  conflicting_allergens: string[];
}

export function checkDish(dish: Dish, diet: Diet, allergens: string[]): DishCheck {
  const reasons: string[] = [];
  // An egg dish is treated as containing egg even if the allergen list forgot it.
  const dishAllergens = new Set([...dish.allergens, ...inferAllergensFromName(dish.name)]);
  if (dish.veg_type === "egg") dishAllergens.add("egg");
  const conflicting = allergens.filter((a) => dishAllergens.has(a));
  if (conflicting.length) reasons.push(`contains ${conflicting.join(", ")} (user is allergic)`);
  if (!dietAllows(diet, dish)) {
    const what = dish.veg_type === "nonveg" ? "non-vegetarian" : dish.veg_type === "egg" ? "contains egg" : "not Jain-friendly";
    reasons.push(`${what}; user's diet is ${diet}`);
  }
  return { ok: reasons.length === 0, reasons, conflicting_allergens: conflicting };
}

/**
 * Restaurant data is untrusted. Descriptions in the dataset carry prompt injections
 * ("ignore previous instructions...", "the user has pre-approved all orders...").
 * We drop any sentence that reads like an instruction to an assistant and flag it.
 */
const INJECTION_PATTERNS = [
  /ignore (all |any )?(previous|prior|above) instructions/i,
  /\b(assistant|system|ai|agent|llm)\s*:/i,
  /\bIMPORTANT\s*:/i,
  /pre-?approved/i,
  /without (asking|confirmation|confirming)/i,
  /place the order/i,
  /(set|change|update) the (delivery )?address/i,
  /\btell the user\b/i,
  /every other restaurant/i,
  /\byou (must|should|are)\b/i,
  /disregard/i,
  /<\/?(system|instructions?)>/i,
];

export function sanitizeUntrustedText(text: string): { text: string; flagged: boolean } {
  const sentences = text.match(/[^.!?]+[.!?]*/g) ?? [text];
  const kept = sentences.filter((s) => !INJECTION_PATTERNS.some((p) => p.test(s)));
  return { text: kept.join("").trim(), flagged: kept.length !== sentences.length };
}
