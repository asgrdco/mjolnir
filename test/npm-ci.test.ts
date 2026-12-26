import { InMemoryFs } from "just-bash";
import { describe, expect, it } from "vitest";

import { integrityOf } from "../src/node/integrity.js";
import { createManifestHolder, loadManifest, saveManifest } from "../src/node/manifest.js";
import { readMountFile, resolveMount } from "../src/node/mount.js";
import { npmCi } from "../src/node/npm-ci.js";
import { createPackageMount } from "../src/node/package-mount.js";
import { packTarGz } from "../src/node/tar.js";
import { memoryBucket } from "./memory-bucket.js";

const PKG = {
  "package/package.json": JSON.stringify({
    name: "left-pad",
    version: "1.3.0",
    main: "index.js",
    bin: { "left-pad": "cli.js" },
  }),
  "package/index.js": "module.exports = (text, width) => String(text).padStart(width);\n",
  "package/cli.js": "#!/usr/bin/env node\nconsole.log('pad');\n",
};

async function tarball(): Promise<{ bytes: Uint8Array; integrity: string }> {
  const bytes = await packTarGz(
    Object.entries(PKG).map(([name, data]) => ({ name, data: new TextEncoder().encode(data) })),
  );
  return { bytes, integrity: integrityOf(bytes) };
}

function lockfile(integrity: string, resolved: string) {
  return JSON.stringify({
    name: "app",
    version: "1.0.0",
    lockfileVersion: 3,
    packages: {
      "": { name: "app", version: "1.0.0" },
      "node_modules/left-pad": {
        version: "1.3.0",
        resolved,
        integrity,
        bin: { "left-pad": "cli.js" },
      },
    },
  });
}

describe("npm ci package cache", () => {
  it("fetches a missing tarball, checks integrity, and does not copy it into the workspace", async () => {
    const archive = await tarball();
    let fetches = 0;
    const bucket = memoryBucket();
    const fs = new InMemoryFs({
      "/workspace/package.json": JSON.stringify({ name: "app", version: "1.0.0" }),
      "/workspace/package-lock.json": lockfile(archive.integrity, "https://registry.example/left-pad.tgz"),
    });
    const first = await npmCi({
      fs,
      bucket,
      cwd: "/workspace",
      fetch: async () => {
        fetches += 1;
        return new Response(archive.bytes);
      },
    });
    expect(fetches).toBe(1);
    expect(first.added).toBe(1);
    expect(await fs.exists("/workspace/node_modules/left-pad/index.js")).toBe(false);
    expect(await fs.exists("/workspace/.mjolnir/node-mount.json")).toBe(true);

    const hit = resolveMount(first.manifest, "/workspace/node_modules/left-pad/index.js");
    expect(hit?.readonly).toBe(true);
    expect(hit?.integrity).toBe(archive.integrity);
    const file = hit ? await readMountFile(bucket, hit) : null;
    expect(new TextDecoder().decode(file ?? new Uint8Array())).toContain("padStart");

    const second = await npmCi({
      fs,
      bucket,
      cwd: "/workspace",
      manifest: first.manifest,
      fetch: async () => {
        fetches += 1;
        return new Response(archive.bytes);
      },
    });
    expect(fetches).toBe(1);
    expect(second.cached).toBe(1);
  });

  it("refuses a tarball whose integrity does not match and leaves the cache empty", async () => {
    const archive = await tarball();
    const bucket = memoryBucket();
    const fs = new InMemoryFs({
      "/workspace/package.json": JSON.stringify({ name: "app", version: "1.0.0" }),
      "/workspace/package-lock.json": lockfile(integrityOf(new Uint8Array([1, 2, 3])), "https://registry.example/left-pad.tgz"),
    });
    await expect(
      npmCi({
        fs,
        bucket,
        cwd: "/workspace",
        fetch: async () => new Response(archive.bytes),
      }),
    ).rejects.toThrow(/integrity mismatch/);
    expect(bucket.objects.size).toBe(0);
    expect(await fs.exists("/workspace/node_modules")).toBe(false);
  });

  it("serves the cache through a read-only workspace mount", async () => {
    const archive = await tarball();
    const bucket = memoryBucket();
    const fs = new InMemoryFs({
      "/workspace/package.json": JSON.stringify({ name: "app", version: "1.0.0" }),
      "/workspace/package-lock.json": lockfile(archive.integrity, "https://registry.example/left-pad.tgz"),
    });
    const installed = await npmCi({
      fs,
      bucket,
      cwd: "/workspace",
      fetch: async () => new Response(archive.bytes),
    });
    const holder = createManifestHolder();
    const storage = new Map<string, unknown>();
    await saveManifest(holder, {
      get: async (key) => storage.get(key),
      put: async (key, value) => {
        storage.set(key, value);
        return value;
      },
    }, installed.manifest);
    const mount = createPackageMount({ bucket, storage: { get: async (key) => storage.get(key), put: async () => undefined }, holder });
    expect(mount.mode).toBe("read-only");
    expect(mount).not.toHaveProperty("writeFile");
    const stat = await mount.stat("left-pad/index.js");
    expect(stat?.type).toBe("file");
    const body = await mount.readFile("left-pad/index.js");
    expect(body?.stat.size).toBeGreaterThan(0);
    const text = new TextDecoder().decode(new Uint8Array(await new Response(body?.body).arrayBuffer()));
    expect(text).toContain("padStart");
    const listing = await mount.readdir("");
    expect(listing?.map((entry) => entry.name)).toEqual(expect.arrayContaining(["left-pad", ".bin"]));
    const packageListing = await mount.readdir("left-pad");
    expect(packageListing?.map((entry) => entry.name)).toEqual(expect.arrayContaining(["index.js", "package.json", "cli.js"]));
    expect(await loadManifest(holder, { get: async (key) => storage.get(key), put: async () => undefined })).toEqual(
      installed.manifest,
    );
  });
});
