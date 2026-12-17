import { Miniflare } from "miniflare";
import { describe, expect, it } from "vitest";

describe("durable object via worker loopback", () => {
  it("forwards a dynamic worker fetch through the worker entry to the owning object", async () => {
    const script = `
      import { DurableObject, exports } from "cloudflare:workers";
      const childCode = \`
        export default {
          async fetch(request) {
            const incoming = await request.json();
            const response = await fetch(incoming.host, {
              method: "POST",
              body: JSON.stringify({ n: 41 }),
            });
            return response;
          },
        };
      \`;
      export class Agent extends DurableObject {
        async fetch(request) {
          const url = new URL(request.url);
          if (url.hostname === "mjolnir-quickjs-host") {
            const body = await request.json();
            return Response.json({ saw: body.n + 1 });
          }
          const child = this.env.LOADER.get("child-probe", () => ({
            compatibilityDate: "2025-12-10",
            compatibilityFlags: ["nodejs_compat"],
            mainModule: "child.js",
            modules: { "child.js": childCode },
            globalOutbound: exports.default,
          }));
          const response = await child.getEntrypoint().fetch("https://child/", {
            method: "POST",
            body: JSON.stringify({ host: "https://mjolnir-quickjs-host/fs?id=" + this.ctx.id.toString() }),
          });
          return new Response(await response.text(), { status: response.status });
        }
      }
      export default {
        async fetch(request, env) {
          const url = new URL(request.url);
          if (url.hostname === "mjolnir-quickjs-host") {
            const id = env.AGENT.idFromString(url.searchParams.get("id"));
            return env.AGENT.get(id).fetch(request);
          }
          const id = env.AGENT.idFromName("session");
          return env.AGENT.get(id).fetch(request);
        },
      };
    `;
    const mf = new Miniflare({
      modules: true,
      script,
      compatibilityDate: "2025-12-10",
      compatibilityFlags: ["nodejs_compat", "experimental"],
      workerLoaders: { LOADER: {} },
      durableObjects: { AGENT: "Agent" },
    });
    try {
      const response = await mf.dispatchFetch("https://mjolnir.test/");
      const text = await response.text();
      expect(response.status, text).toBe(200);
      const body = JSON.parse(text) as { saw: number };
      expect(body.saw).toBe(42);
    } finally {
      await mf.dispose();
    }
  });
});
