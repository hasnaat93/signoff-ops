/** POST /api/probe (plan 3.4a). Routes are thin wrappers: `export const POST = handleProbe`. */
import { notImplemented } from "../domain/todo.ts";

export async function handleProbe(_req: Request): Promise<Response> {
  return notImplemented("handleProbe");
}
