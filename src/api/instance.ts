/**
 * Per-instance singletons for the API layer (plan 3.1, 7, AC-24). One serverless instance builds these once and every
 * request after that reuses them:
 * - the policy (validated at import),
 * - the frozen world (`getWorld`, built once), checked once against the policy's channel list,
 * - the discovered catalog (one `tools/list` round through a temporary in-memory host over an empty ledger).
 * A request host is then created with `createRequestHost`, which passes the cached catalog as `knownCatalog`, so a
 * request never runs `tools/list` again.
 * Counters (`catalogBuildCount`, `worldBuildCount` in src/world/generate.ts) let tests prove that a repeat request
 * rebuilds nothing.
 */
import { createInMemoryHost } from "../host/mcp-host.ts";
import type { TestableHost } from "../host/mcp-host.ts";
import { policy } from "../host/policy-config.ts";
import type { Policy } from "../host/policy-config.ts";
import { assertChannelsMatch } from "../host/policy.ts";
import type { Catalog } from "../host/types.ts";
import type { FlakyConfig, LedgerEntry } from "../domain/types.ts";
import { EffectsLedger } from "../world/world.ts";
import type { WorldData } from "../world/world.ts";
import { getWorld } from "../world/generate.ts";
import type { ServerContext } from "../servers/common.ts";

export function getPolicy(): Policy {
  return policy;
}

let worldChecked = false;

/**
 * The deep-frozen world, the same object on every call. The first call also runs the startup check that the policy's
 * channel list equals the world's channels; a mismatch throws (and keeps throwing, so a bad build never serves).
 */
export function getWorldCached(): WorldData {
  const world = getWorld();
  if (!worldChecked) {
    assertChannelsMatch(policy, world.channels.map((c) => c.name));
    worldChecked = true;
  }
  return world;
}

let cachedCatalog: Promise<Catalog> | undefined;
let catalogBuilds = 0;

/**
 * The discovered catalog, built once per instance by running `tools/list` against fresh servers over in-memory
 * transport (an empty ledger, then closed). Two callers at once share one build. A failed discovery is not remembered.
 */
export function getCatalogCached(): Promise<Catalog> {
  cachedCatalog ??= (async () => {
    catalogBuilds += 1;
    const host = await createInMemoryHost({ context: { world: getWorldCached(), ledger: new EffectsLedger() }, policy });
    try {
      return await host.catalog();
    } finally {
      await host.close();
    }
  })().catch((err: unknown) => {
    cachedCatalog = undefined;
    throw err;
  });
  return cachedCatalog;
}

/** How many discovery rounds this process ran (tests compare deltas). */
export function catalogBuildCount(): number {
  return catalogBuilds;
}

/** Test helper: forget the cached catalog (the next request discovers again). */
export function resetCatalogCache(): void {
  cachedCatalog = undefined;
}

export interface RequestHost {
  host: TestableHost;
  /** the context the servers use; `flaky.seen` is mutated by the servers */
  context: ServerContext;
}

/**
 * A host for one request: real servers over in-memory transport, the cached world, a ledger seeded from `effects`
 * (the sealed state), the cached catalog as `knownCatalog`. The caller must `await host.close()` when done.
 */
export async function createRequestHost(opts: { effects?: readonly LedgerEntry[]; flaky?: FlakyConfig; onWrite?: (entry: LedgerEntry) => void } = {}): Promise<RequestHost> {
  const knownCatalog = await getCatalogCached();
  const context: ServerContext = {
    world: getWorldCached(),
    ledger: new EffectsLedger(opts.effects ?? []),
    ...(opts.flaky ? { flaky: opts.flaky } : {}),
    ...(opts.onWrite ? { onWrite: opts.onWrite } : {}),
  };
  const host = await createInMemoryHost({ context, policy, knownCatalog });
  return { host, context };
}

/** Test helper: forget every cached singleton that this module owns (the world itself stays; `getWorld` owns it). */
export function resetInstanceForTests(): void {
  cachedCatalog = undefined;
  worldChecked = false;
}
