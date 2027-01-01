import { parseJsonc } from "./biome-jsonc.js";

/** Merge Biome configs left to right. Later objects win; arrays concatenate. */
export function mergeBiomeConfig(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    if (key === "extends") continue;
    const prev = out[key];
    if (isPlainObject(prev) && isPlainObject(value)) {
      out[key] = mergeBiomeConfig(prev, value);
      continue;
    }
    if (Array.isArray(prev) && Array.isArray(value)) {
      out[key] = [...prev, ...value];
      continue;
    }
    out[key] = value;
  }
  return out;
}

export function parseBiomeConfig(text: string, path: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseJsonc(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`biome: failed to parse ${path}: ${detail}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`biome: ${path} must contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

export function extendSpecs(configuration: Record<string, unknown>): string[] {
  const ext = configuration.extends;
  const specs = Array.isArray(ext) ? ext : typeof ext === "string" ? [ext] : [];
  return specs.filter((spec): spec is string => typeof spec === "string" && spec !== "//");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
