import { defineConfig } from "vitest/config";

const workersShim = new URL("./test/cloudflare-workers-shim.ts", import.meta.url).pathname;

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    server: {
      deps: {
        inline: [/@cloudflare\/computer/],
      },
    },
  },
  resolve: {
    alias: {
      "cloudflare:workers": workersShim,
    },
  },
});
