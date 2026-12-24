/**
 * All committed recordings. The recorder adds one JSON-attribute import per trace file in evals/traces/
 * (import r1 from "../evals/traces/R1.json" with { type: "json" }) and lists it here. Never edit a trace by hand.
 */
import type { Trace } from "./domain/trace.ts";

export const traces: Trace[] = [];
