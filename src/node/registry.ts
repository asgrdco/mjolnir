import { verifyIntegrity } from "./integrity.js";
import { hasPackage, putPackage, readMeta, type PackageBucket, type PackageMeta } from "./r2.js";
import { extractTarGz } from "./tar.js";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export function defaultRegistry(): string {
  return "https://registry.npmjs.org";
}

export function registryPackageUrl(registry: string, name: string): string {
  const base = registry.replace(/\/$/, "");
  return `${base}/${name.replace("/", "%2f")}`;
}

interface Packument {
  "dist-tags"?: Record<string, string>;
  versions?: Record<string, PackageVersion>;
}

interface PackageVersion {
  version?: string;
  dist?: { tarball?: string; integrity?: string };
  bin?: string | Record<string, string>;
  os?: string[];
  cpu?: string[];
}

function parseNum(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function cmpNum(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

export function satisfies(version: string, spec: string): boolean {
  const raw = spec.trim();
  if (!raw || raw === "*" || raw === "latest" || raw === "x") return true;
  const actual = parseNum(version);
  if (!actual) return version === raw;
  const op = /^(>=|<=|\^|~|=)?\s*v?(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!op) return version === raw || version.startsWith(`${raw}.`);
  const want: [number, number, number] = [Number(op[2]), Number(op[3]), Number(op[4])];
  const cmp = cmpNum(actual, want);
  if (op[1] === "^") return actual[0] === want[0] && cmp >= 0;
  if (op[1] === "~") return actual[0] === want[0] && actual[1] === want[1] && cmp >= 0;
  if (op[1] === ">=") return cmp >= 0;
  if (op[1] === "<=") return cmp <= 0;
  return cmp === 0;
}

export function pickVersion(pack: Packument, spec: string): string | undefined {
  const raw = spec.trim();
  const tags = pack["dist-tags"] ?? {};
  if (!raw || raw === "*" || raw === "latest") return tags.latest;
  if (tags[raw]) return tags[raw];
  if (pack.versions?.[raw]) return raw;
  const matches = Object.keys(pack.versions ?? {}).filter((version) => satisfies(version, raw));
  if (!matches.length) return undefined;
  matches.sort((a, b) => {
    const left = parseNum(a);
    const right = parseNum(b);
    if (!left || !right) return a < b ? -1 : 1;
    return cmpNum(left, right);
  });
  return matches[matches.length - 1];
}

/** `name`, `name@version`, or `@scope/name@version`. */
export function parseSpec(spec: string): { name: string; version: string } {
  const text = spec.trim();
  if (text.startsWith("@")) {
    const slash = text.indexOf("/");
    if (slash < 0) throw new Error(`invalid package spec ${text}`);
    const at = text.indexOf("@", slash);
    if (at < 0) return { name: text, version: "" };
    return { name: text.slice(0, at), version: text.slice(at + 1) };
  }
  const at = text.lastIndexOf("@");
  if (at <= 0) return { name: text, version: "" };
  return { name: text.slice(0, at), version: text.slice(at + 1) };
}

function binsOf(meta: PackageVersion, name: string): Record<string, string> | undefined {
  if (!meta.bin) return undefined;
  if (typeof meta.bin === "string") {
    const base = name.split("/").pop() ?? name;
    return { [base]: meta.bin };
  }
  return { ...meta.bin };
}

export async function fetchTarball(
  url: string,
  integrity: string | undefined,
  fetchImpl: FetchLike,
): Promise<Uint8Array> {
  const response = await fetchImpl(url, { headers: { "user-agent": "mjolnir-npm" } });
  if (!response.ok) throw new Error(`tarball ${response.status} ${url}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (integrity && !verifyIntegrity(bytes, integrity)) {
    throw new Error(`integrity mismatch for ${url}`);
  }
  return bytes;
}

/**
 * Download a package version into the shared cache when it is not already there.
 * Returns the stored metadata. A present `meta.json` means the bytes were
 * verified on the way in, so a hit does not fetch again.
 */
export async function ensurePackage(
  bucket: PackageBucket,
  registry: string,
  name: string,
  spec: string,
  fetchImpl: FetchLike,
): Promise<{ integrity: string; meta: PackageMeta; version: string }> {
  const response = await fetchImpl(registryPackageUrl(registry, name), {
    headers: { accept: "application/vnd.npm.install-v1+json", "user-agent": "mjolnir-npm" },
  });
  if (!response.ok) throw new Error(`registry ${response.status} for ${name}`);
  const pack = (await response.json()) as Packument;
  const version = pickVersion(pack, spec);
  if (!version) throw new Error(`no version of ${name} matches ${spec || "latest"}`);
  const doc = pack.versions?.[version];
  const tarball = doc?.dist?.tarball;
  const integrity = doc?.dist?.integrity;
  if (!doc || !tarball || !integrity) throw new Error(`${name}@${version} has no tarball integrity`);
  if (await hasPackage(bucket, integrity)) {
    const meta = await readMeta(bucket, integrity);
    if (meta) return { integrity, meta, version };
  }
  const bytes = await fetchTarball(tarball, integrity, fetchImpl);
  const extracted = await extractTarGz(bytes);
  const meta = await putPackage(bucket, integrity, extracted, {
    name,
    version,
    bins: binsOf(doc, name),
  });
  return { integrity, meta, version };
}
