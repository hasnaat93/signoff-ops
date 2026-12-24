import { describe, expect, it } from "vitest";
import { canonical } from "../../src/domain/canonical.ts";
import { generateWorld, getWorld, worldBuildCount } from "../../src/world/generate.ts";
import { DEFAULT_SEED } from "../../src/world/world.ts";

describe("world: determinism, freezing and the build counter", () => {
  it("the same seed gives the same bytes", () => {
    expect(canonical(generateWorld(DEFAULT_SEED))).toBe(canonical(generateWorld(DEFAULT_SEED)));
    expect(canonical(generateWorld(5))).toBe(canonical(generateWorld(5)));
    expect(JSON.stringify(generateWorld())).toBe(JSON.stringify(generateWorld(DEFAULT_SEED)));
  });

  it("a different seed gives a different world with the same pinned shape", () => {
    const a = generateWorld(DEFAULT_SEED);
    const b = generateWorld(DEFAULT_SEED + 1);
    expect(canonical(a)).not.toBe(canonical(b));
    // hand-written issues do not move
    expect(b.issues.find((i) => i.id === "FF-2214")).toEqual(a.issues.find((i) => i.id === "FF-2214"));
    expect(b.tasks.find((t) => t.id === "BRD-0919")).toEqual(a.tasks.find((t) => t.id === "BRD-0919"));
  });

  it("is deeply frozen: no level can be changed", () => {
    const w = generateWorld();
    expect(Object.isFrozen(w)).toBe(true);
    expect(Object.isFrozen(w.issues)).toBe(true);
    expect(Object.isFrozen(w.issues[0])).toBe(true);
    expect(Object.isFrozen(w.issues[0]!.comments)).toBe(true);
    expect(Object.isFrozen(w.issues[0]!.comments[0])).toBe(true);
    expect(Object.isFrozen(w.tasks[0]!.links)).toBe(true);
    expect(Object.isFrozen(w.channels[0]!.members)).toBe(true);
    expect(() => {
      (w.issues[0] as { title: string }).title = "changed";
    }).toThrow(TypeError);
    expect(() => {
      (w.issues as unknown as unknown[]).push({});
    }).toThrow(TypeError);
  });

  it("getWorld builds once and returns the same object every time", () => {
    const first = getWorld();
    const before = worldBuildCount();
    for (let i = 0; i < 25; i++) expect(getWorld()).toBe(first);
    expect(worldBuildCount()).toBe(before);
  });

  it("generateWorld counts its builds", () => {
    const before = worldBuildCount();
    generateWorld(3);
    generateWorld(4);
    expect(worldBuildCount()).toBe(before + 2);
  });

  it("getWorld equals the default-seed world", () => {
    expect(canonical(getWorld())).toBe(canonical(generateWorld(DEFAULT_SEED)));
  });
});
