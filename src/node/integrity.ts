import { createHash } from "node:crypto";

export interface IntegrityId {
  /** `sha512` or `sha1`. */
  algo: string;
  /** Lowercase hex of the digest, used as the R2 key. */
  hex: string;
  /** Original token, `sha512-<base64>`. */
  token: string;
}

const SUPPORTED = new Set(["sha512", "sha384", "sha256", "sha1"]);

/** First supported SRI token in an npm `integrity` string. */
export function parseIntegrity(integrity: string): IntegrityId {
  const tokens = integrity.trim().split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    const dash = token.indexOf("-");
    if (dash <= 0) continue;
    const algo = token.slice(0, dash).toLowerCase();
    if (!SUPPORTED.has(algo)) continue;
    const b64 = token.slice(dash + 1);
    const raw = Buffer.from(b64, "base64");
    if (!raw.length) continue;
    return { algo, hex: raw.toString("hex"), token };
  }
  throw new Error(`unsupported integrity ${integrity}`);
}

/** npm's integrity is the digest of the gzipped tarball, not the extracted tar. */
export function verifyIntegrity(bytes: Uint8Array, integrity: string): boolean {
  const tokens = integrity.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  return tokens.some((token) => {
    const dash = token.indexOf("-");
    if (dash <= 0) return false;
    const algo = token.slice(0, dash).toLowerCase();
    if (!SUPPORTED.has(algo)) return false;
    let actual: string;
    try {
      actual = createHash(algo).update(bytes).digest("base64");
    } catch {
      return false;
    }
    return actual === token.slice(dash + 1);
  });
}

export function integrityOf(bytes: Uint8Array, algo = "sha512"): string {
  return `${algo}-${createHash(algo).update(bytes).digest("base64")}`;
}
