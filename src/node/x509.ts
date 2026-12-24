import { createHash, createPublicKey, createVerify, X509Certificate as NativeX509 } from "node:crypto";

/**
 * workerd aborts Node's `X509Certificate` constructor for some RSA keys
 * (`expected keyAlgorithm.hash != nullptr`). When that happens the runtime
 * uses this parser and checks signatures with `createVerify` instead.
 */
export interface X509View {
  subject: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  fingerprint: string;
  fingerprint256: string;
  fingerprint512: string;
  serialNumber: string;
  publicKey: ReturnType<typeof createPublicKey>;
  raw: Buffer;
  toString(): string;
  checkIssued(other: X509View): boolean;
  verify(publicKey: ReturnType<typeof createPublicKey>): boolean;
}

const OID: Record<string, string> = {
  "2.5.4.3": "CN",
  "2.5.4.6": "C",
  "2.5.4.7": "L",
  "2.5.4.8": "ST",
  "2.5.4.10": "O",
  "2.5.4.11": "OU",
};

const SIG: Record<string, string> = {
  "1.2.840.113549.1.1.5": "RSA-SHA1",
  "1.2.840.113549.1.1.11": "RSA-SHA256",
  "1.2.840.113549.1.1.12": "RSA-SHA384",
  "1.2.840.113549.1.1.13": "RSA-SHA512",
  "1.2.840.10045.4.3.2": "sha256",
  "1.2.840.10045.4.3.3": "sha384",
  "1.2.840.10045.4.3.4": "sha512",
};

interface Tlv {
  tag: number;
  start: number;
  value: number;
  end: number;
}

function readTlv(buf: Uint8Array, offset: number): Tlv {
  const tag = buf[offset] ?? 0;
  let length = buf[offset + 1] ?? 0;
  let value = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let i = 0; i < count; i += 1) length = (length << 8) | (buf[offset + 2 + i] ?? 0);
    value = offset + 2 + count;
  }
  return { tag, start: offset, value, end: value + length };
}

function children(buf: Uint8Array, tlv: Tlv): Tlv[] {
  const out: Tlv[] = [];
  let cursor = tlv.value;
  while (cursor < tlv.end) {
    const next = readTlv(buf, cursor);
    out.push(next);
    cursor = next.end;
  }
  return out;
}

function oidOf(buf: Uint8Array, tlv: Tlv): string {
  const bytes = buf.subarray(tlv.value, tlv.end);
  if (!bytes.length) return "";
  const parts = [Math.floor((bytes[0] ?? 0) / 40), (bytes[0] ?? 0) % 40];
  let value = 0;
  for (let i = 1; i < bytes.length; i += 1) {
    const byte = bytes[i] ?? 0;
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      parts.push(value);
      value = 0;
    }
  }
  return parts.join(".");
}

function nameOf(buf: Uint8Array, tlv: Tlv): string {
  const rdns: string[] = [];
  for (const set of children(buf, tlv)) {
    for (const seq of children(buf, set)) {
      const [oid, value] = children(buf, seq);
      if (!oid || !value) continue;
      const key = OID[oidOf(buf, oid)] ?? oidOf(buf, oid);
      rdns.push(`${key}=${new TextDecoder().decode(buf.subarray(value.value, value.end))}`);
    }
  }
  return rdns.join(", ");
}

function timeOf(buf: Uint8Array, tlv: Tlv): string {
  const text = new TextDecoder().decode(buf.subarray(tlv.value, tlv.end)).replace(/Z$/, "");
  const year = tlv.tag === 23 ? Number(text.slice(0, 2)) + (Number(text.slice(0, 2)) >= 50 ? 1900 : 2000) : Number(text.slice(0, 4));
  const rest = tlv.tag === 23 ? text.slice(2) : text.slice(4);
  const month = rest.slice(0, 2);
  const day = rest.slice(2, 4);
  const hour = rest.slice(4, 6);
  const minute = rest.slice(6, 8);
  const second = rest.slice(8, 10) || "00";
  return new Date(Date.UTC(year, Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second))).toISOString();
}

function fingerprint(der: Uint8Array, algo: string): string {
  return createHash(algo)
    .update(der)
    .digest("hex")
    .toUpperCase()
    .replace(/(.{2})(?=.)/g, "$1:");
}

function pemBody(pem: string | Buffer | Uint8Array): Buffer {
  if (typeof pem !== "string") return Buffer.from(pem);
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return Buffer.from(body, "base64");
}

export function parseX509(input: string | Buffer | Uint8Array): X509View {
  const raw = pemBody(input);
  const der = new Uint8Array(raw);
  const root = readTlv(der, 0);
  const [tbs, sigAlgo, sigBits] = children(der, root);
  if (!tbs || !sigAlgo || !sigBits) throw new Error("not an X.509 certificate");
  const tbsParts = children(der, tbs);
  let index = 0;
  if ((tbsParts[0]?.tag ?? 0) === 0xa0) index = 1;
  const serial = tbsParts[index];
  const issuer = tbsParts[index + 2];
  const validity = tbsParts[index + 3];
  const subject = tbsParts[index + 4];
  const spki = tbsParts[index + 5];
  if (!serial || !issuer || !validity || !subject || !spki) throw new Error("truncated X.509 certificate");
  const [notBefore, notAfter] = children(der, validity);
  if (!notBefore || !notAfter) throw new Error("certificate has no validity");
  const algoOid = children(der, sigAlgo)[0];
  const algo = SIG[algoOid ? oidOf(der, algoOid) : ""] ?? "RSA-SHA256";
  const signature = der.subarray(sigBits.value + 1, sigBits.end);
  const tbsBytes = der.subarray(tbs.start, tbs.end);
  const spkiPem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(der.subarray(spki.start, spki.end)).toString("base64")}\n-----END PUBLIC KEY-----\n`;
  const publicKey = createPublicKey(spkiPem);
  const subjectText = nameOf(der, subject);
  const issuerText = nameOf(der, issuer);
  const view: X509View = {
    subject: subjectText,
    issuer: issuerText,
    validFrom: timeOf(der, notBefore),
    validTo: timeOf(der, notAfter),
    fingerprint: fingerprint(der, "sha1"),
    fingerprint256: fingerprint(der, "sha256"),
    fingerprint512: fingerprint(der, "sha512"),
    serialNumber: Buffer.from(der.subarray(serial.value, serial.end)).toString("hex"),
    publicKey,
    raw,
    toString() {
      return typeof input === "string" ? input : raw.toString("utf8");
    },
    checkIssued(other: X509View) {
      return other.subject === issuerText && view.verify(other.publicKey);
    },
    verify(key) {
      const verifier = createVerify(algo);
      verifier.update(tbsBytes);
      return verifier.verify(key, signature);
    },
  };
  return view;
}

export function createX509(input: string | Buffer | Uint8Array): NativeX509 | X509View {
  try {
    return new NativeX509(input);
  } catch {
    return parseX509(input);
  }
}
