/** Enough of `cloudflare:workers` for constructing the computer backends under Node. */
export class WorkerEntrypoint {
  constructor(
    readonly ctx?: unknown,
    readonly env?: unknown,
  ) {}
}

export class RpcTarget {}

export class DurableObject {
  constructor(
    readonly ctx?: unknown,
    readonly env?: unknown,
  ) {}
}

/** Lets host-side router tests pass `workerLoopback` without a real Worker entry. */
export const exports = {
  default: {
    async fetch() {
      return new Response("ok");
    },
  },
};
