/** Seeded world generator (plan 3.5). Counts and traps are pinned by tests/world. */
import type { WorldData } from "./world.ts";
import { notImplemented } from "../domain/todo.ts";

/** Deterministic, deep-frozen. Same seed, same bytes. */
export function generateWorld(_seed?: number): WorldData {
  return notImplemented("generateWorld");
}

/** Built once per instance and reused (AC-24 counter test reads `worldBuildCount`). */
export function getWorld(): WorldData {
  return notImplemented("getWorld");
}
export function worldBuildCount(): number {
  return notImplemented("worldBuildCount");
}
