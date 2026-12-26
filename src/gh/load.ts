export type GhWasmFetch = (url: string) => Promise<Response>;

/** Fetch `gh.wasm` once and reuse the bytes for later Worker Loader compiles. */
export function createGhWasmCache(fetchImpl: GhWasmFetch = fetch): {
  load(url: string): Promise<ArrayBuffer>;
} {
  let pending: Promise<ArrayBuffer> | undefined;
  let cachedUrl = "";
  return {
    load(url: string) {
      if (!pending || cachedUrl !== url) {
        cachedUrl = url;
        pending = fetchWasm(url, fetchImpl).catch((error) => {
          pending = undefined;
          cachedUrl = "";
          throw error;
        });
      }
      return pending;
    },
  };
}

async function fetchWasm(url: string, fetchImpl: GhWasmFetch): Promise<ArrayBuffer> {
  const response = await fetchImpl(url);
  if (!response.ok) {
    throw new Error("failed to fetch gh.wasm: " + response.status + " " + url);
  }
  return response.arrayBuffer();
}
