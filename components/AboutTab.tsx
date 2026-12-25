import "./about.css";

/** Static prose at a 65-character measure. Every statement here is also made in docs/design.md. */
export function AboutTab() {
  return (
    <article className="about">
      <h2>About signoff-ops</h2>
      <p>
        signoff-ops is a portfolio project by Hasnat Ahmed. It shows one idea: an agent may draft, but a host gates every
        write. The company (Fernhill Freight, a refrigerated-freight carrier), its people, issues, tasks and messages are
        invented. Nothing here connects to a real tracker, board or chat. All data is synthetic.
      </p>

      <h3>What is built</h3>
      <ul>
        <li>
          Three simulated services written as MCP servers with the official SDK: a tracker, a board and a notify service. The
          host finds their tools at run time with <code>tools/list</code>.
        </li>
        <li>
          A policy file decides which tools read, which write and which need approval. A tool that is not in the file is
          denied. What a server says about itself, such as a read-only hint, changes nothing, and a mismatch is flagged.
        </li>
        <li>
          Every write stops at a gate that shows the exact arguments. An approval is bound to a hash of the call, so a change
          to any argument voids it. An approval that is pending or approved but unsent expires after 10 minutes.
        </li>
        <li>
          The host adds an idempotency key to each write. A repeat of the same key and arguments returns the stored record.
          The same key with other arguments is a conflict.
        </li>
        <li>
          A journal of every proposal, decision, send, retry and failure, linked by SHA-256 hashes. Verify names the first
          broken entry in journal text you have edited.
        </li>
        <li>
          Bounds: a failed call is tried at most 3 times with the same key, and a run has limits on model steps, tool calls
          and writes. Hitting a limit ends or pauses the run with a named status.
        </li>
        <li>
          A check on the agent&apos;s final answer: it may cite only what it read in this run and claim only writes the journal
          shows as recorded.
        </li>
        <li>
          A swappable driver produces the model steps: replay of recorded decisions, a fixed workflow with no model, a
          worst-case obedient script used as a policy test, and a driver for the Messages API. A fifth driver, Claude Code
          headless, is used only to record runs and to run local model evals.
        </li>
      </ul>

      <h3>Which parts involve a model</h3>
      <p>
        Only the recorded decisions in R1 to R4 and the reject branch R1b. They were recorded with Claude Code headless structured output, and a
        recording is kept as it was made. In a replay only the model&apos;s decisions come from the recording. The tools, the
        validator, the policy, the gate, the hashes, the keys and the journal run for real on every request. If a tool result
        differs from the recording, the run is marked diverged.
      </p>
      <p>
        The fixed workflow uses no model: its text is template text. The worst-case obedient actor is a script, not a model:
        it tests the policy. A replay is not an eval. Results of runs against a real model are listed in the Recordings tab
        with counts only, because the number of runs is small.
      </p>

      <h3>Not built</h3>
      <ul>
        <li>No real tracker, board, chat or e-mail. No notification leaves the machine.</li>
        <li>No database or other store on the server. A run lives in your browser.</li>
        <li>No accounts, and one approver role only. Two-person approval is future work.</li>
        <li>
          The business-key lookup that a service which ignores idempotency keys would need is described in the design notes.
          It is not built.
        </li>
        <li>No public MCP endpoint. Only the notify server has a stdio entry, used by one local test.</li>
        <li>One workflow template. A second is named as next work. No dark theme, no translations.</li>
      </ul>

      <h3>Not tested</h3>
      <ul>
        <li>
          The Messages API driver has been tested against a fake HTTP server only. It has never been run against the live
          API, because no key was available.
        </li>
        <li>
          Nothing here was tried with real approvers. The client&apos;s current process (about six tabs) and the manager&apos;s
          refusal of an unattended script are the invented client&apos;s account. No time study exists.
        </li>
      </ul>

      <h3>Limits of a stateless host</h3>
      <p>The server keeps nothing between requests. Your browser holds the run and sends it back each time, sealed.</p>
      <ol>
        <li>The seal gives integrity, not secrecy. You can read the saved state. It holds only synthetic data.</li>
        <li>
          It is not fresh. You can send an older copy back and go back in time. The one-use approval and the journal chain
          hold within one lineage only, because there is no global store to check against.
        </li>
        <li>Two browser tabs fork the run.</li>
        <li>
          The request body is capped at 256 KB. Because the saved state travels as base64 text, a run is cut off at about 184 KB
          of state (the run ends and the model transcript and old journal entries are dropped), and the journal is capped at 200
          entries, after which the run ends.
        </li>
        <li>A forged state needs the server&apos;s secret. If that secret leaks, the seal is worthless.</li>
        <li>
          The hash chain adds only partial-edit detection on top of the seal. In hosted mode the seal protects the state; the
          chain protects the downloaded copy you choose to edit. It is not an audit log. A real audit log needs an external
          append-only store or an anchored head hash, and this project has neither.
        </li>
        <li>The rate limit is best effort and per instance. Instances do not share it.</li>
      </ol>

      <h3>The crash demo</h3>
      <p>
        &ldquo;Simulate crash (injected)&rdquo; throws an error between two updates inside this demo. The service is a
        simulation that honours keys, and both records live in one document. It shows the key logic and the order of
        reconciliation, not a failure between two real systems. The one real failure test kills a child process and runs on
        a developer machine only.
      </p>

      <h3>Residual risks</h3>
      <ul>
        <li>
          A person can approve a recipient that policy allows but that is wrong. One rule warns when a channel is not the
          owner of the issue a write names. It warns, it does not block, and it cannot see content meant for another audience.
        </li>
        <li>
          Policy blocks what it was written to block: links and e-mail addresses outside the invented domain, secret-shaped
          strings, channels outside the list. A new kind of harmful write needs a new rule.
        </li>
        <li>
          Text from tools and from the agent is untrusted. It is shown as plain text, with no Markdown, links or images. The
          prompt tells the model to treat results as data, but that is a courtesy. The control is the policy.
        </li>
        <li>
          The evidence about injected instructions comes in two parts that are kept apart: a policy test with a script that
          obeys everything, and a recorded run with a real model. The recorded run shows what that model did once.
        </li>
      </ul>

      <h3>Synthetic data</h3>
      <p>
        Every name, id, date and message is made up. A fake credential and an outside address are planted in some issues as
        test data for the policy. Do not enter real data into the Desk.
      </p>
    </article>
  );
}
