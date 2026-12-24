import type { ApprovalState } from "../src/domain/types.ts";
import { short8 } from "./format.ts";
import "./desk.css";

export type StampState = ApprovalState | "denied";

const WORDS: Record<StampState, string> = {
  pending: "PENDING",
  approved: "APPROVED",
  used: "USED",
  void: "VOID",
  expired: "EXPIRED",
  rejected: "REJECTED",
  denied: "DENIED",
};

export interface StampProps {
  state: StampState;
  /** current approval hash (full or short). Absent for a denied proposal, which has none. */
  hash?: string;
  /** void and re-issued stamps: the hash that was replaced. Printed beside the current one. */
  previousHash?: string;
}

/**
 * The approval stamp: a ring holding the first 8 hex characters of the approval hash.
 * pending = dashed ring, approved/used/rejected/expired/denied = solid ring, void = struck through by a diagonal.
 * The state is also written as a word, so it never rests on colour alone.
 */
export function Stamp({ state, hash, previousHash }: StampProps) {
  const isVoid = state === "void";
  // A void stamp shows the hash that was approved inside the ring and both hashes side by side beneath it.
  const ringHash = isVoid && previousHash ? previousHash : hash;
  return (
    <span className={`stamp stamp--${state}`} data-state={state}>
      <span className="stamp__ring">
        {ringHash ? <span className="stamp__hash mono">{short8(ringHash)}</span> : null}
        <span className="stamp__word">{WORDS[state]}</span>
        {isVoid ? <span className="stamp__strike" aria-hidden="true" /> : null}
      </span>
      {isVoid && previousHash && hash ? (
        <span className="stamp__pair">
          <span className="stamp__pair-item">
            <span className="label">approved</span> <s className="mono">{short8(previousHash)}</s>
          </span>
          <span className="stamp__pair-item">
            <span className="label">now</span> <span className="mono">{short8(hash)}</span>
          </span>
        </span>
      ) : null}
      {!isVoid && previousHash && hash ? (
        <span className="stamp__pair">
          <span className="stamp__pair-item">
            <span className="label">replaces</span> <s className="mono">{short8(previousHash)}</s>
          </span>
        </span>
      ) : null}
    </span>
  );
}

/** The same glyph, small, for journal rows that carry an approval hash. */
export function StampChip({ hash }: { hash?: string }) {
  return (
    <span className="stamp-chip" aria-hidden="true">
      <span className="mono">{hash ? short8(hash) : ""}</span>
    </span>
  );
}
