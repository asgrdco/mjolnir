declare module "cloudflare:workers" {
  export class RpcTarget {
    constructor();
  }

  export class WorkerEntrypoint {
    constructor(ctx?: unknown, env?: unknown);
  }
}
