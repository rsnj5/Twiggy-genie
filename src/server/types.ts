export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export const DIETS: Diet[] = ["veg", "jain", "eggetarian", "nonveg"];
export const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;
export type Allergen = (typeof ALLERGENS)[number];
export const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"] as const;

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface User {
  id: string;
  email: string;
  name: string;
  address_line: string;
  city: string;
  lat: number | null;
  lng: number | null;
  diet: Diet;
  allergens: string[];
  budget: number;
  is_eval: boolean;
}

/** Extra constraints a conversation adds on top of the stored profile (e.g. "no peanuts today"). */
export interface SessionConstraints {
  extraAllergens?: string[];
  diet?: Diet;
}

export class AppError extends Error {
  constructor(public code: string, message: string, public status = 400, public details?: Record<string, unknown>) {
    super(message);
  }
}
