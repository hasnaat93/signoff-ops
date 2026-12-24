/** Injected time. Engine code never calls Date.now() or setTimeout directly. */
export interface Clock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
}

export type Sleep = (ms: number) => Promise<void>;

export const systemClock: Clock = { now: () => Date.now() };

export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A clock tests move by hand. */
export class ManualClock implements Clock {
  private t: number;
  constructor(start = Date.parse("2026-03-12T09:00:00Z")) {
    this.t = start;
  }
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
  set(ms: number): void {
    this.t = ms;
  }
}

/** A sleep that does not wait, records the delays it was asked for and moves a ManualClock if given. */
export function recordingSleep(clock?: ManualClock): { sleep: Sleep; delays: number[] } {
  const delays: number[] = [];
  const sleep: Sleep = async (ms) => {
    delays.push(ms);
    clock?.advance(ms);
  };
  return { sleep, delays };
}

export function isoAt(clock: Clock): string {
  return new Date(clock.now()).toISOString();
}

/** The fixed "synthetic today" of the seeded world (plan 3.5). */
export const WORLD_NOW_ISO = "2026-03-12T09:00:00Z";
