# Rollout: a pilot plan

For the invented Fernhill Freight scenario in [the brief](brief.md). Nothing here has been run with a real team. It is the plan a real pilot would follow, and the risks it would carry.

## Phase 0: shadow mode

The agent proposes and people do the work as they do today. Nothing is written by the agent.

- **What exists:** the agent can read the tracker, the runbooks and the board, and every write stops at a gate. This repo has no "shadow" switch. The existing part that gives the effect is the gate: the approver rejects every slip, and the proposals stay in the journal.
- **What to do:** for each real P1 or P2 issue, Maya triages as usual. The agent triages the same issue. Compare the two: the issue picked, the runbook cited, the duplicate decision, the task, the recipient.
- **What to time** (so the baseline can be measured for real, because this repo has none): minutes from "issue opened" to "task on the board" and to "squad notified"; minutes of Maya's own hands-on triage per issue; how many issues a day; how often a duplicate task or a wrong channel is found afterwards; and how long a person takes to read and approve a slip.
- **Exit:** the team agrees the proposals are good enough to be worth approving, and the baseline numbers exist.

## Phase 1: gated writes, one approver role

The approver role is the on-call engineer. Every write still needs a person to press approve on the slip that shows the exact arguments. The approval is bound to those arguments: if they change, it is void.

- Start with `board.create_task` and `notify.send_message` only. The repo's policy file also lists `tracker.add_comment`, which the workflow never uses but a model could still propose. The pilot's own policy file should leave it out.
- Keep the channel allowlist in `policy/policy.json` short and owned by one named person.
- Review every approved write the next morning for the first weeks.
- The repo has no accounts. A pilot needs real sign-in so that "who approved" is a person, not a browser.

## Later work

- **Two-person approval.** Tomasz wants to know who approved what (the client's account). A second approver for P1 escalations is the first candidate. Not built.
- **A second workflow template.** Only `workflows/triage-issue/` exists. The next one would be an ownership lookup that proposes a notice but never a task. The folder format (`SKILL.md` plus `steps.json`) is ready for it. Not built.
- **A durable audit store.** See the risks table.

## Kill switch and rollback

- **Stop the agent writing.** Remove the write entries from `policy/policy.json` and redeploy. The file still loads. The host never shows a tool that is not in the policy to a model, and denies a proposal for it (`not_in_policy`). The tests that assert the workflow's tools are allowed would fail, which is the intended alarm that the change was made. In a real deployment, also revoke the credentials the host would use for the three services. This repo has none: its services are simulated.
- **Stop the hosted demo's runs.** Remove `SEAL_SECRET` from the deployment. On Vercel `POST /api/run` then answers 503. The policy, catalog and journal-verify routes do not use the secret and keep answering.
- **Rollback.** The tools have no delete or undo. A task or message the agent created has to be closed by a person. Keep the journal of the run, which names the idempotency key and the id of each effect.

## Risks

| Risk | What the repo does | What is left |
|---|---|---|
| Wrong but allowlisted recipient (a P4 ticket telling the managers' channel to escalate) | A visible warning at the gate (`channel_not_owner_of_target_issue`). Not blocked. | A tired approver can still approve it. This is residual risk. |
| Reviewer fatigue | The slip shows exact arguments and the warnings. Approvals expire after 10 minutes. | Nothing stops habitual approval. Track the approve rate and the edit rate in the pilot. |
| Prompt injection in ticket text | Ticket text is marked as untrusted data. The policy refuses http(s) URLs and e-mail addresses outside `fernhill.example`, secret-shaped text, channels off the allowlist and tools it does not list, whatever the model decides. `evals/deterministic/injection.test.ts` tests this against a worst-case obedient stub. | That test is about the policy, not about any model. Text that is wrong but inside the allowlist is not caught. The model eval counts how often a model tries a refused write. |
| Stateless sealed state | The browser holds the run state, sealed so it cannot be edited. The seal secret is an environment variable. | A visitor can resubmit an older state and go back in time. Two tabs fork a run. State is capped at about 184 KB. A leaked secret makes the seal worthless. |
| No durable audit store | The journal is a hash chain that detects partial edits. | It does not detect tail truncation, and anyone who can rewrite the whole chain can forge it. A real pilot needs an external append-only store, or a head hash written somewhere the agent cannot change. |
| A service that ignores idempotency keys | The host sends a key per write. The simulated services honour it, and the crash tests rely on that. | A real service that ignores keys needs a business-key lookup before a retry (search the board by title and linked issue before creating again). That is described, not built. |
| Real failure between two systems | One real process-kill test (`npm run test:local`) for the notify server. | The browser crash button is injected by the demo and shows the key logic, not a failure between two real systems. |

## What was not tested

- The Messages API driver against the live API. It is tested against a fake HTTP server only.
- The hosted site beyond a hand probe of the API. The browser smoke runs against `next start`, not against the Vercel deployment.
- Rate limiting across more than one instance. The limiter is per instance and best effort.
- Any real tracker, board or chat service, and any real user.
