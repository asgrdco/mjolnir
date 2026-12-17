import { parseIntegrity, type IntegrityId } from "./integrity.js";
import type { TarEntry } from "./tar.js";

/**
 * The R2 methods `npm ci` uses. A real `R2Bucket` satisfies this.
 *
 * Layout (shared by every workspace, content-addressed, immutable):
 *
 * ```
 * pkg/v1/sha512/<hex>/meta.json
 * pkg/v1/sha512/<hex>/files/<path-inside-package>
 * pkg/v1/bins/<url-encoded-bin-name>.json
 * ```
 *
 * `<hex>` is the integrity digest. File objects are the extracted bytes,
 * not the gzipped tarball. `meta.json` is written last; its presence means
 * the package is complete. Bin index objects point at an integrity so
 * `npx` can run a cached package that is not in the local lockfile.
 */
export interface PackageObject {
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface PackageBucket {
  get(key: string): Promise<PackageObject | null>;
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  head(key: string): Promise<{ size: number } | null>;
}

export interface PackageMeta {
  integrity: string;
  name?: string;
  version?: string;
  bins?: Record<string, string>;
  entries: Array<{ path: string; kind: "file" | "dir" | "symlink"; mode: number; size: number; target?: string }>;
}

export interface BinRecord {
  integrity: string;
  name: string;
  version: string;
  /** Path of the bin inside the package, such as `cli.js`. */
  binPath: string;
  packageName: string;
}

export function packagePrefix(id: IntegrityId): string {
  return `pkg/v1/${id.algo}/${id.hex}`;
}

export function metaKey(id: IntegrityId): string {
  return `${packagePrefix(id)}/meta.json`;
}

export function fileKey(id: IntegrityId, filePath: string): string {
  const safe = filePath.split("/").filter((part) => part && part !== "." && part !== "..").join("/");
  return `${packagePrefix(id)}/files/${safe}`;
}

export function binKey(name: string): string {
  return `pkg/v1/bins/${encodeURIComponent(name)}.json`;
}

export async function hasPackage(bucket: PackageBucket, integrity: string): Promise<boolean> {
  const head = await bucket.head(metaKey(parseIntegrity(integrity)));
  return head !== null;
}

export async function readMeta(bucket: PackageBucket, integrity: string): Promise<PackageMeta | null> {
  const object = await bucket.get(metaKey(parseIntegrity(integrity)));
  if (!object) return null;
  return object.json<PackageMeta>();
}

export async function readPackageFile(bucket: PackageBucket, integrity: string, filePath: string): Promise<Uint8Array | null> {
  const object = await bucket.get(fileKey(parseIntegrity(integrity), filePath));
  if (!object) return null;
  return new Uint8Array(await object.arrayBuffer());
}

export async function putPackage(
  bucket: PackageBucket,
  integrity: string,
  extracted: readonly TarEntry[],
  info: { name?: string; version?: string; bins?: Record<string, string> } = {},
): Promise<PackageMeta> {
  const id = parseIntegrity(integrity);
  const entries: PackageMeta["entries"] = [];
  for (const entry of extracted) {
    if (!entry.path) continue;
    entries.push({
      path: entry.path,
      kind: entry.kind,
      mode: entry.mode,
      size: entry.data?.byteLength ?? entry.target?.length ?? 0,
      ...(entry.target ? { target: entry.target } : {}),
    });
    if (entry.kind === "file" && entry.data) {
      await bucket.put(fileKey(id, entry.path), entry.data, {
        httpMetadata: { contentType: "application/octet-stream" },
      });
    }
  }
  const meta: PackageMeta = {
    integrity,
    name: info.name,
    version: info.version,
    bins: info.bins,
    entries,
  };
  await bucket.put(metaKey(id), JSON.stringify(meta), {
    httpMetadata: { contentType: "application/json" },
  });
  if (info.bins) {
    for (const [binName, binPath] of Object.entries(info.bins)) {
      const record: BinRecord = {
        integrity,
        name: binName,
        version: info.version ?? "",
        binPath,
        packageName: info.name ?? "",
      };
      await bucket.put(binKey(binName), JSON.stringify(record), {
        httpMetadata: { contentType: "application/json" },
      });
    }
  }
  return meta;
}

export async function readBin(bucket: PackageBucket, name: string): Promise<BinRecord | null> {
  const object = await bucket.get(binKey(name));
  if (!object) return null;
  return object.json<BinRecord>();
}
