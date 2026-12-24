/**
 * Local entry point: the notify server over stdio (AC-09 only; no other server has one, nothing is public).
 * Env: NOTIFY_LEDGER_FILE (append-only ledger lines), NOTIFY_DIE_AFTER_LEDGER_WRITE=1 (exit before replying, for the kill test).
 * Run with `node src/servers/stdio/notify.ts` (Node type stripping).
 */
import { notImplemented } from "../../domain/todo.ts";

notImplemented("stdio notify server");
