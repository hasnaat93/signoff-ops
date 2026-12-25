# signoff-ops

Portfolio project by Hasnat Ahmed. An agent drafts; a host gates every write. All data is synthetic (an invented freight carrier, "Fernhill Freight"). Design notes: `docs/design.md`.

## Commands
- `npm ci` install from the lockfile (exact pins; add no dependency without a decision).
- `npm run typecheck` `tsc --noEmit` (flags: `verbatimModuleSyntax`, `erasableSyntaxOnly`, `allowImportingTsExtensions`).
- There is no linter; `npm run typecheck` is the static check.
- `npm test` vitest: everything except `tests/local` and `tests/build`. No network, no model.
- `npm run test:local` real child-process tests (a killed stdio server; needs no network).
- `npm run test:build` checks the build output; run `npm run build` first.
- `npm run eval:det` deterministic eval, no model; writes `evals/results/deterministic.json` with the current commit. Rerun it after changing `evals/` or the engine.
- `npm run build` then `npm start`. `npm run smoke:run` starts `next start` with a throwaway secret, runs the browser smoke test (Chrome via playwright-core) and stops the server; build first. `npm run smoke -- <url>` runs it against a server you started.
- `npm run record -- <R1|R1b|R2|R3|R4>` and `npm run eval:model` call the real model through `claude -p` and cost money, within a ledger and a cap. Use the `record-run` skill. `npm run eval:model -- --dry-run` only prints the plan and the estimate.

## Rules
- The policy file (`policy/policy.json`) decides read/write class and approval. Server annotations never decide anything. A tool that is not in the file is denied.
- Never edit a recorded trace (`evals/traces/*.json`). Re-record or keep the honest result.
- Heavy commands (install, build, browser, the full test run) one at a time. Stop any server you start.
- Imports use explicit `.ts` extensions, `import type` for types, no enums, no namespaces, no constructor parameter properties (Node runs the `.ts` files directly).
- Engine code takes the injected clock, sleep and seeded rng: no `Date.now` or `Math.random` there.
- Next.js here is 16.5 with breaking changes: read `node_modules/next/dist/docs/` before changing `app/`. Route files set `runtime = "nodejs"` and `dynamic = "force-dynamic"`.
- Never write a home-directory path, session id, token or private e-mail into a tracked file; `tests/scrub.test.ts` checks.
- Test names start with the acceptance id when one applies (`AC-07: ...`). Invariant tests in `evals/deterministic/` start with `[inv:...]`.

## Skills
- `.claude/skills/record-run/SKILL.md`: record a run or run the model eval, check the trace, state the run count.
- `workflows/<name>/SKILL.md` and `steps.json`: the runtime workflow template the host loads. `tests/skills.test.ts` checks both kinds.
- `.claude/settings.json` denies reading `.env*` and holds no hook.

## Map
- `src/domain` shared types, canonical JSON, hashes, seal, redaction. `src/world` seeded data and effects ledger.
- `src/servers` three MCP servers (tracker, board, notify). `src/host` MCP client, catalog, policy, validation.
- `src/engine` loop, gate, journal. `src/drivers` replay, template, stub, anthropic, claude-code. `src/api` request handlers.
- `app/` and `components/` the Desk. `evals/` deterministic suites, model cases, traces, results. `scripts/` recorder, evals, smoke.
- `docs/` the client brief, the design notes, the acceptance map (`acceptance.md`) and the rollout plan.
