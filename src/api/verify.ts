/** POST /api/verify (plan 3.4a): checks the hash chain of a journal the visitor pasted. No secret, no state. */
import { VerifyRequestSchema } from "../domain/api.ts";
import type { VerifyResponse } from "../domain/api.ts";
import { verifyJournal } from "../engine/journal.ts";
import { errorResponse, guardAndRead, jsonResponse } from "./http.ts";

export async function handleVerify(req: Request): Promise<Response> {
  const read = await guardAndRead(req);
  if ("res" in read) return read.res;
  // Accept either {journal: [...]} or the bare array the Desk downloads.
  const body = Array.isArray(read.json) ? { journal: read.json } : read.json;
  const parsed = VerifyRequestSchema.safeParse(body);
  if (!parsed.success) return errorResponse("bad_request", "Send the journal as a JSON list of entries.");
  const result: VerifyResponse = verifyJournal(parsed.data.journal);
  return jsonResponse(200, result);
}
