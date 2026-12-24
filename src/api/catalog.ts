/** GET /api/catalog: the memoised discovered catalog (plan 3.4a, AC-24 cache counter). */
import { createInMemoryHost } from "../host/mcp-host.ts";
import { policy } from "../host/policy-config.ts";
import type { Catalog } from "../host/types.ts";
import { EffectsLedger } from "../world/world.ts";
import { getWorld } from "../world/generate.ts";
import { errorResponse, guardAndRead, jsonResponse } from "./http.ts";

let cached: Promise<Catalog> | undefined;
let builds = 0;

/**
 * The discovered catalog, built once per instance by running `tools/list` against fresh servers over in-memory
 * transport. A failed discovery is not remembered. The run handler passes this to the host as `knownCatalog`.
 */
export function getCachedCatalog(): Promise<Catalog> {
  cached ??= (async () => {
    builds += 1;
    const host = await createInMemoryHost({ context: { world: getWorld(), ledger: new EffectsLedger() }, policy });
    try {
      return await host.catalog();
    } finally {
      await host.close();
    }
  })().catch((err: unknown) => {
    cached = undefined;
    throw err;
  });
  return cached;
}

/** How many discovery rounds this process ran (tests compare deltas). */
export function catalogBuildCount(): number {
  return builds;
}

/** Test helper: forget the cached catalog. */
export function resetCatalogCache(): void {
  cached = undefined;
}

export async function handleCatalog(req: Request): Promise<Response> {
  const read = await guardAndRead(req);
  if ("res" in read) return read.res;
  try {
    return jsonResponse(200, await getCachedCatalog());
  } catch {
    return errorResponse("internal", "Tool discovery failed.");
  }
}
