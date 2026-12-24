/** POST /api/run (plan 3.4a). Routes are thin wrappers: `export const POST = handleRun`. */
import { notImplemented } from "../domain/todo.ts";

export async function handleRun(_req: Request): Promise<Response> {
  return notImplemented("handleRun");
}
