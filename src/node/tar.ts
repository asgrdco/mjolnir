import { PACKAGE_BYTE_BUDGET } from "./limits.js";

export interface TarEntry {
  /** Path inside the package, with the leading `package/` segment removed. */
  path: string;
  kind: "file" | "dir" | "symlink";
  mode: number;
  data?: Uint8Array;
  target?: string;
}

const CHUNK = 1024 * 1024;

class ByteReader {
  private buf = new Uint8Array(0);
  private done = false;
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  async take(n: number): Promise<Uint8Array | null> {
    while (this.buf.length < n && !this.done) {
      const next = await this.reader.read();
      if (next.done) {
        this.done = true;
        break;
      }
      const merged = new Uint8Array(this.buf.length + next.value.length);
      merged.set(this.buf);
      merged.set(next.value, this.buf.length);
      this.buf = merged;
    }
    if (!this.buf.length) return null;
    const nread = Math.min(n, this.buf.length);
    const out = this.buf.slice(0, nread);
    this.buf = this.buf.subarray(nread);
    return out;
  }

  async discard(n: number): Promise<void> {
    let left = n;
    while (left > 0) {
      const chunk = await this.take(Math.min(left, CHUNK));
      if (!chunk?.length) return;
      left -= chunk.length;
    }
  }
}

function cstr(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end));
}

function octal(bytes: Uint8Array): number {
  const text = cstr(bytes).trim();
  if (!text) return 0;
  const value = Number.parseInt(text, 8);
  return Number.isFinite(value) ? value : 0;
}

function isZero(block: Uint8Array): boolean {
  for (let i = 0; i < block.length; i += 1) if (block[i]) return false;
  return true;
}

function parsePax(text: string): Record<string, string> {
  const map: Record<string, string> = {};
  let offset = 0;
  while (offset < text.length) {
    const space = text.indexOf(" ", offset);
    if (space < 0) break;
    const len = Number(text.slice(offset, space));
    if (!len) break;
    const body = text.slice(space + 1, offset + len);
    const eq = body.indexOf("=");
    if (eq > 0) map[body.slice(0, eq)] = body.slice(eq + 1).replace(/\n$/, "");
    offset += len;
  }
  return map;
}

/** Drop the `package/` prefix npm puts on every tarball member. */
export function packagePath(name: string): string {
  const parts = name.split("/").filter((part) => part && part !== "." && part !== "..");
  if (parts[0] === "package") parts.shift();
  return parts.join("/");
}

async function readExact(reader: ByteReader, size: number): Promise<Uint8Array> {
  const out = new Uint8Array(size);
  let filled = 0;
  while (filled < size) {
    const chunk = await reader.take(size - filled);
    if (!chunk?.length) break;
    out.set(chunk, filled);
    filled += chunk.length;
  }
  return out.subarray(0, filled);
}

/**
 * Extract a gzipped ustar/pax tarball into memory.
 * Throws if the archive expands past `budget` bytes.
 */
export async function extractTarGz(bytes: Uint8Array, budget = PACKAGE_BYTE_BUDGET): Promise<TarEntry[]> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = new ByteReader(stream.getReader());
  const entries: TarEntry[] = [];
  let pendingName = "";
  let globalPax: Record<string, string> = {};
  let nextPax: Record<string, string> = {};
  let zeros = 0;
  let total = 0;

  for (;;) {
    const header = await reader.take(512);
    if (!header || header.length < 512) break;
    if (isZero(header)) {
      zeros += 1;
      if (zeros >= 2) break;
      continue;
    }
    zeros = 0;
    const type = String.fromCharCode(header[156] ?? 0);
    const overlay = { ...globalPax, ...nextPax };
    nextPax = {};
    const prefix = cstr(header.subarray(345, 500));
    const shortName = cstr(header.subarray(0, 100));
    let name =
      pendingName ||
      overlay.path ||
      (prefix ? `${prefix.replace(/\/$/, "")}/${shortName}` : shortName);
    pendingName = "";
    const headerSize = octal(header.subarray(124, 136));
    const meta = type === "x" || type === "g" || type === "L" || type === "K";
    const size = !meta && overlay.size ? Number(overlay.size) : headerSize;
    const mode = (octal(header.subarray(100, 108)) & 0o7777) || (type === "5" ? 0o755 : 0o644);
    let link = overlay.linkpath || cstr(header.subarray(157, 257));
    const pad = size % 512 === 0 ? 0 : 512 - (size % 512);

    if (meta) {
      const raw = await readExact(reader, size);
      await reader.discard(pad);
      const text = new TextDecoder().decode(raw).replace(/\0+$/, "");
      if (type === "L") pendingName = text;
      else if (type === "K") link = text;
      else if (type === "g") globalPax = { ...globalPax, ...parsePax(text) };
      else nextPax = parsePax(text);
      continue;
    }

    const path = packagePath(name);
    if (type === "5") {
      if (path) entries.push({ path, kind: "dir", mode: mode || 0o755 });
      await reader.discard(size + pad);
      continue;
    }
    if (type === "2") {
      if (path) entries.push({ path, kind: "symlink", mode, target: link });
      await reader.discard(size + pad);
      continue;
    }
    if (type !== "0" && type !== "\0") {
      await reader.discard(size + pad);
      continue;
    }
    total += size;
    if (total > budget) {
      throw new Error(`package expands past ${budget} bytes`);
    }
    const data = await readExact(reader, size);
    await reader.discard(pad);
    if (path) entries.push({ path, kind: "file", mode: mode || 0o644, data });
  }
  return entries;
}

function headerChecksum(header: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 32 : (header[i] ?? 0);
  return sum;
}

function writeOctal(header: Uint8Array, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, "0");
  for (let i = 0; i < text.length && i < length; i += 1) header[offset + i] = text.charCodeAt(i);
}

function writeString(header: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = new TextEncoder().encode(value);
  header.set(bytes.subarray(0, length), offset);
}

/** Build a gzipped tarball. Used by tests and by anything that has to round-trip an archive. */
export async function packTarGz(
  files: Array<{ name: string; data?: Uint8Array; mode?: number; kind?: "file" | "dir" | "symlink"; target?: string }>,
): Promise<Uint8Array> {
  const blocks: Uint8Array[] = [];
  for (const file of files) {
    const kind = file.kind ?? "file";
    const name = kind === "dir" && !file.name.endsWith("/") ? `${file.name}/` : file.name;
    const header = new Uint8Array(512);
    writeString(header, 0, 100, name);
    writeOctal(header, 100, 8, file.mode ?? (kind === "dir" ? 0o755 : 0o644));
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    const data = kind === "file" ? (file.data ?? new Uint8Array()) : new Uint8Array();
    writeOctal(header, 124, 12, data.length);
    writeOctal(header, 136, 12, 0);
    header.fill(32, 148, 156);
    header[156] = kind === "dir" ? 53 : kind === "symlink" ? 50 : 48;
    if (kind === "symlink" && file.target) writeString(header, 157, 100, file.target);
    writeString(header, 257, 6, "ustar");
    header[263] = 48;
    header[264] = 48;
    const sum = headerChecksum(header);
    writeOctal(header, 148, 7, sum);
    header[155] = 32;
    blocks.push(header);
    if (data.length) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) blocks.push(new Uint8Array(pad));
    }
  }
  blocks.push(new Uint8Array(1024));
  const tar = concat(blocks);
  const compressed = new Blob([tar]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(compressed).arrayBuffer());
}

function concat(parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
