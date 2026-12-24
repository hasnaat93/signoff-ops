# signoff-ops

Portfolio project by Hasnat Ahmed. An agent drafts; a host gates every write. All data is synthetic (an invented freight carrier, "Fernhill Freight"). Design source: `docs/plan.md`.

## Commands
- `npm ci` install from the lockfile (exact pins; add no dependency without a decision).
- `npm run typecheck` `tsc --noEmit` (flags: `verbatimModuleSyntax`, `erasableSyntaxOnly`, `allowImportingTsExtensions`).
- `npm test` vitest, everything except `tests/local` and `tests/build`.
- `npm run test:local` real child-process tests (needs no network).
- `npm run eval:det` deterministic eval, no model; writes `evals/results/deterministic.json`.
- `npm run build` then `npm start`; `npm run smoke` browser smoke against a running server (Chrome via playwright-core).

## Rules
- The policy file (`policy/policy.json`) decides read/write class and approval. Server annotations never decide anything.
- Never edit a recorded trace in `evals/traces/`. Re-record or keep the honest result.
- Imports use explicit `.ts` extensions, `import type` for types, no enums, no namespaces, no constructor parameter properties (Node runs the `.ts` files directly).
- Next.js here is 16.5 with breaking changes: read `node_modules/next/dist/docs/` before changing `app/`.
- Never write a home-directory path, session id, token or private e-mail into a tracked file; `tests/scrub.test.ts` checks.

## Map
- `src/domain` shared types, canonical JSON, hashes, seal, redaction. `src/world` seeded data and effects ledger.
- `src/servers` three MCP servers (tracker, board, notify). `src/host` MCP client, catalog, policy, validation.
- `src/engine` loop, gate, journal. `src/drivers` replay, template, stub, anthropic, claude-code. `src/api` request handlers.
- `app/` and `components/` the Desk. `evals/` deterministic suites, model cases, traces, results.
