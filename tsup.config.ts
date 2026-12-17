import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
  target: "es2022",
  platform: "neutral",
  external: [/^@cloudflare\/computer($|\/)/, "cloudflare:workers", "just-bash", "ai", "zod"],
});
