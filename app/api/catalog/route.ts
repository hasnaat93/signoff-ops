import { handleCatalog } from "../../../src/api/catalog.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

export const GET = handleCatalog;
