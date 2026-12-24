/**
 * GET /api/catalog (plan 3.4a, 5.2 Policy tab): the memoised discovered catalog plus the public policy.
 * The cache lives in instance.ts; the names below are kept so the run handler and older tests import from here.
 */
import type { Policy } from "../host/policy-config.ts";
import type { Catalog } from "../host/types.ts";
import { errorResponse, guardAndRead, jsonResponse } from "./http.ts";
import { catalogBuildCount, getCatalogCached, getPolicy, resetCatalogCache } from "./instance.ts";

export { catalogBuildCount, resetCatalogCache };
export const getCachedCatalog = getCatalogCached;

/**
 * What the Policy tab shows. Everything in policy.json is public, so this is the file itself with the secret pattern
 * split into source and flags (the page shows both). Nothing here is secret: it is the same text as the repository.
 */
export interface PublicPolicy {
  version: number;
  limits: Policy["limits"];
  channels: string[];
  escalation: Policy["escalation"];
  freeText: { maxLength: number; denyPattern: string };
  secretDeny: { source: string; flags: string };
  tools: Policy["tools"];
}

export function publicPolicy(p: Policy = getPolicy()): PublicPolicy {
  return {
    version: p.version,
    limits: p.limits,
    channels: p.channels,
    escalation: p.escalation,
    freeText: { maxLength: p.freeText.maxLength, denyPattern: p.freeText.denyPattern },
    secretDeny: { source: p.secretDeny, flags: p.secretDenyFlags },
    tools: p.tools,
  };
}

/** Response body: the discovered catalog fields (`servers`, `tools`) plus `policy`. */
export type CatalogResponse = Catalog & { policy: PublicPolicy };

export async function handleCatalog(req: Request): Promise<Response> {
  const read = await guardAndRead(req);
  if ("res" in read) return read.res;
  try {
    const body: CatalogResponse = { ...(await getCatalogCached()), policy: publicPolicy() };
    return jsonResponse(200, body);
  } catch {
    return errorResponse("internal", "Tool discovery failed.");
  }
}
