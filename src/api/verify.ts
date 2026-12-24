/** POST /api/verify (plan 3.4a). Routes are thin wrappers: `export const POST = handleVerify`. */
import { notImplemented } from "../domain/todo.ts";

export async function handleVerify(_req: Request): Promise<Response> {
  return notImplemented("handleVerify");
}
