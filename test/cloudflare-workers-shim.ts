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
