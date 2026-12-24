/**
 * Contract between the presentational Desk components (this folder) and the container that wires them to /api/run.
 * Types only: nothing here may import runtime code from src/ (zod must not reach the browser bundle).
 */
import type { ApiErrorCode } from "../src/domain/api.ts";
import type { RecordedId } from "../src/domain/types.ts";

/** What the source picker offers. R1b is not pickable: it is the recorded reject branch of R1. */
export type SourceOptionId = "R1" | "R2" | "R3" | "R4" | "template" | "stub";

/** What `start` needs: the API-level source plus the recording id for recorded runs. */
export interface SourceChoice {
  source: "recorded" | "template" | "stub";
  recordedId?: Exclude<RecordedId, "R1b">;
}

export type CrashPointChoice = "before_send" | "after_send";

export interface DeskHandlers {
  onStart(source: SourceChoice, request: string): void;
  onAdvance(): void;
  /** `args` is the full replacement argument object for an edit. `hold` records the approval without sending. */
  onDecide(stepId: string, decision: "approve" | "reject" | "edit", args?: Record<string, unknown>, reason?: string, hold?: boolean): void;
  onReissue(stepId: string): void;
  onArmCrash(point: CrashPointChoice): void;
  onRetry(): void;
  onTamper(stepId: string): void;
  onSetFlaky(tool: string, failFirst: number): void;
  onReset(): void;
  onDownloadJournal(): void;
  onVerify(text: string): void;
}

/** Result of POST /api/verify (or a local JSON parse failure), shown by VerifyBox. */
export interface VerifyResult {
  ok: boolean;
  /** position in the pasted array */
  firstBadIndex?: number;
  reason?: string;
}

/** Errors the Desk shows next to the run (plan 5.2). Not part of RunView. */
export interface DeskError {
  code: ApiErrorCode | "offline";
  message?: string;
  retryAfterSeconds?: number;
}
