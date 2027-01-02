const DICTIONARY = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXY";
const BINARY = DICTIONARY.length;
const INVALID_CHAR_REGEX = /[\u0000-\u001F"#$%&*+,:;<=>?[\]^`{|}\u007F]/g;

/** Astro `shorthash`, used for image transform suffixes. */
export function shorthash(text: string): string {
  let integer = bitwise(text);
  const sign = integer < 0 ? "Z" : "";
  integer = Math.abs(integer);
  let result = "";
  while (integer >= BINARY) {
    const num = integer % BINARY;
    integer = Math.floor(integer / BINARY);
    result = DICTIONARY[num] + result;
  }
  if (integer > 0) result = DICTIONARY[integer] + result;
  return sign + result;
}

function bitwise(str: string): number {
  let hash = 0;
  if (str.length === 0) return hash;
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash = hash & hash;
  }
  return hash;
}

/** Deterministic serialization matching Astro's `deterministicString` for plain objects. */
export function deterministicString(input: unknown): string {
  if (typeof input === "string") return JSON.stringify(input);
  if (typeof input === "symbol" || typeof input === "function") return input.toString();
  if (typeof input === "bigint") return `${input}n`;
  if (input === globalThis || input === undefined || input === null || typeof input === "boolean" || typeof input === "number" || typeof input !== "object") {
    return `${input}`;
  }
  if (Array.isArray(input)) {
    let ret = `(${input.constructor.name}:[`;
    for (const [k, v] of input.entries()) ret += `(${k}:${deterministicString(v)}),`;
    return `${ret}])`;
  }
  if (input instanceof Map || isPlainObject(input)) {
    const sortable: Array<[string, string]> = [];
    const entries = input instanceof Map ? input.entries() : Object.entries(input);
    for (const [k, v] of entries) sortable.push([deterministicString(k), deterministicString(v)]);
    sortable.sort(([a], [b]) => a.localeCompare(b));
    let ret = `(${input.constructor.name}:[`;
    for (const [k, v] of sortable) ret += `(${k}:${v}),`;
    return `${ret}])`;
  }
  return String(input);
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

/** Passthrough (`noop`) image service hashes only `src`. */
export function hashTransform(transform: Record<string, unknown>, imageService: string, propertiesToHash: readonly string[]): string {
  const hashFields: Record<string, unknown> = { imageService };
  for (const prop of propertiesToHash) hashFields[prop] = transform[prop];
  return shorthash(deterministicString(hashFields));
}

export function propsToFilename(filePath: string, hash: string, format?: string): string {
  const decoded = decodeURIComponent(filePath.split("?")[0] ?? filePath);
  const ext = extname(decoded);
  const base = basename(decoded, ext).replace(INVALID_CHAR_REGEX, "_");
  const outputExt = format ? `.${format}` : ext;
  return `/_astro/${base}_${hash}${outputExt}`;
}

function basename(filePath: string, ext: string): string {
  let end = filePath.length;
  while (end > 0 && filePath[end - 1] === "/") end -= 1;
  const stripped = filePath.slice(0, end);
  const lastSlash = stripped.lastIndexOf("/");
  const base = lastSlash === -1 ? stripped : stripped.slice(lastSlash + 1);
  if (ext && base.endsWith(ext)) return base.slice(0, base.length - ext.length);
  return base;
}

function extname(filePath: string): string {
  const lastSlash = filePath.lastIndexOf("/");
  const base = lastSlash === -1 ? filePath : filePath.slice(lastSlash + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot);
}

/** Width and height from a JPEG SOF marker. Returns null when the bytes are not a JPEG. */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1] ?? 0;
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2;
      continue;
    }
    const size = ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0);
    if (marker >= 0xc0 && marker <= 0xc3) {
      const height = ((bytes[offset + 5] ?? 0) << 8) | (bytes[offset + 6] ?? 0);
      const width = ((bytes[offset + 7] ?? 0) << 8) | (bytes[offset + 8] ?? 0);
      return { width, height };
    }
    offset += 2 + size;
  }
  return null;
}

export function imageFormat(path: string): string {
  const ext = extname(path).slice(1).toLowerCase();
  if (ext === "jpeg") return "jpg";
  return ext || "jpg";
}

/** Intrinsic size for the image formats the passthrough builder accepts. */
export function imageSize(bytes: Uint8Array, path: string): { width: number; height: number } | null {
  return jpegSize(bytes) ?? pngSize(bytes) ?? gifSize(bytes) ?? webpSize(bytes) ?? svgSize(bytes, path);
}

function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  return { width: readU32(bytes, 16), height: readU32(bytes, 20) };
}

function gifSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 10) return null;
  const header = String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0, bytes[4] ?? 0, bytes[5] ?? 0);
  if (header !== "GIF87a" && header !== "GIF89a") return null;
  return { width: (bytes[6] ?? 0) | ((bytes[7] ?? 0) << 8), height: (bytes[8] ?? 0) | ((bytes[9] ?? 0) << 8) };
}

function webpSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 30) return null;
  const riff = String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0);
  const webp = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0);
  if (riff !== "RIFF" || webp !== "WEBP") return null;
  const chunk = String.fromCharCode(bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0);
  if (chunk === "VP8X" && bytes.length >= 30) {
    const width = 1 + ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16));
    const height = 1 + ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16));
    return { width, height };
  }
  if (chunk === "VP8 " && bytes.length >= 30) {
    const width = ((bytes[26] ?? 0) | ((bytes[27] ?? 0) << 8)) & 0x3fff;
    const height = ((bytes[28] ?? 0) | ((bytes[29] ?? 0) << 8)) & 0x3fff;
    return { width, height };
  }
  if (chunk === "VP8L" && bytes.length >= 25) {
    const bits = (bytes[21] ?? 0) | ((bytes[22] ?? 0) << 8) | ((bytes[23] ?? 0) << 16) | ((bytes[24] ?? 0) << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

function svgSize(bytes: Uint8Array, path: string): { width: number; height: number } | null {
  if (!path.toLowerCase().endsWith(".svg")) return null;
  const text = new TextDecoder().decode(bytes);
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0];
  if (!tag) return null;
  const width = svgLength(tag, "width");
  const height = svgLength(tag, "height");
  if (width && height) return { width, height };
  const viewBox = /\bviewBox\s*=\s*["']\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*["']/i.exec(tag);
  if (!viewBox) return null;
  const boxWidth = Number(viewBox[3]);
  const boxHeight = Number(viewBox[4]);
  if (!Number.isFinite(boxWidth) || !Number.isFinite(boxHeight) || boxWidth <= 0 || boxHeight <= 0) return null;
  return { width: Math.round(boxWidth), height: Math.round(boxHeight) };
}

function svgLength(tag: string, name: string): number | null {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"']+)["']`, "i").exec(tag);
  if (!match) return null;
  const value = /^\s*(\d+(?:\.\d+)?)(px)?\s*$/i.exec(match[1] ?? "");
  if (!value) return null;
  const size = Number(value[1]);
  return Number.isFinite(size) && size > 0 ? Math.round(size) : null;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 24) | ((bytes[offset + 1] ?? 0) << 16) | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0);
}
