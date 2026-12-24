import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// AC-22 / plan 5.3: parse the token file and recompute every contrast ratio of the plan's table.

const css = readFileSync(new URL("../../app/globals.css", import.meta.url), "utf8");

function tokens(source: string): Record<string, string> {
  const root = /:root\s*\{([\s\S]*?)\}/.exec(source);
  if (!root) throw new Error("no :root block in app/globals.css");
  const out: Record<string, string> = {};
  for (const m of root[1].matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/gi)) out[m[1]] = m[2].trim();
  return out;
}

function channel(v: number): number {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`token is not a #rrggbb colour: "${hex}"`);
  const [r, g, b] = [m[1], m[2], m[3]].map((h) => channel(parseInt(h, 16)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(fg: string, bg: string): number {
  const a = luminance(fg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const t = tokens(css);
const COLOUR_TOKENS = ["paper", "panel", "ink", "ink-2", "rule", "control-edge", "seal", "seal-ink", "ok", "ok-bg", "void", "void-bg", "wait", "wait-bg"];

describe("design tokens", () => {
  it("AC-22: every colour token exists, is a six-digit hex and is not empty", () => {
    for (const name of COLOUR_TOKENS) {
      expect(t[name], `token --${name}`).toBeTruthy();
      expect(t[name], `token --${name}`).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it("AC-22: the plan's values are kept", () => {
    expect(t.paper.toLowerCase()).toBe("#f2f4f6");
    expect(t.seal.toLowerCase()).toBe("#0b5c73");
    expect(t["control-edge"].toLowerCase()).toBe("#6b7685");
  });

  it("the ratio function is right on known pairs", () => {
    expect(ratio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(ratio("#777777", "#ffffff")).toBeGreaterThan(4.4);
    expect(ratio("#777777", "#ffffff")).toBeLessThan(4.6);
  });
});

describe("contrast ratios (plan 5.3 table)", () => {
  const AA = 4.5;
  const cases: Array<[string, string, string, number]> = [
    ["ink on paper", "ink", "paper", AA],
    ["ink on panel", "ink", "panel", AA],
    ["ink-2 on paper", "ink-2", "paper", AA],
    ["ink-2 on panel", "ink-2", "panel", AA],
    ["control-edge on panel (non-text)", "control-edge", "panel", 3],
    ["control-edge on paper (non-text)", "control-edge", "paper", 3],
    ["seal-ink (white) on seal", "seal-ink", "seal", AA],
    ["seal on paper", "seal", "paper", AA],
    ["seal on panel", "seal", "panel", AA],
    ["ok on ok-bg", "ok", "ok-bg", AA],
    ["ok on panel", "ok", "panel", AA],
    ["void on void-bg", "void", "void-bg", AA],
    ["void on panel", "void", "panel", AA],
    ["wait on wait-bg", "wait", "wait-bg", AA],
    ["wait on panel", "wait", "panel", AA],
    ["ink on ok-bg", "ink", "ok-bg", AA],
    ["ink on void-bg", "ink", "void-bg", AA],
    ["ink on wait-bg", "ink", "wait-bg", AA],
    ["ink-2 on wait-bg", "ink-2", "wait-bg", AA],
    ["ok on paper", "ok", "paper", AA],
    ["void on paper", "void", "paper", AA],
    ["wait on paper", "wait", "paper", AA],
    ["paper on ink (write chip)", "paper", "ink", AA],
    ["ink-2 on ok-bg", "ink-2", "ok-bg", AA],
  ];
  for (const [name, fg, bg, min] of cases) {
    it(`AC-22: ${name} is at least ${min}:1`, () => {
      expect(ratio(t[fg], t[bg])).toBeGreaterThanOrEqual(min);
    });
  }

  it("AC-22: the published figures of the plan hold (rounded to one decimal)", () => {
    const r1 = (fg: string, bg: string) => Math.round(ratio(t[fg], t[bg]) * 10) / 10;
    expect(r1("ink", "paper")).toBeGreaterThanOrEqual(16);
    expect(r1("ink-2", "paper")).toBeGreaterThanOrEqual(6.8);
    expect(r1("control-edge", "panel")).toBeGreaterThanOrEqual(4.5);
    expect(r1("seal-ink", "seal")).toBeGreaterThanOrEqual(7.4);
    expect(r1("seal", "paper")).toBeGreaterThanOrEqual(6.7);
  });
});
