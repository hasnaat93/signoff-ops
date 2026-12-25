import { AboutTab } from "../components/AboutTab.tsx";
import { Desk } from "../components/Desk.tsx";
import { PolicyTab } from "../components/PolicyTab.tsx";
import { RunsTab } from "../components/RunsTab.tsx";
import { Tabs } from "../components/Tabs.tsx";
import { deskRecordings, loadRecordings, loadResults } from "../src/results.ts";
import { INJECTION_ADDRESS } from "../src/world/fixtures.ts";

/**
 * Reads only committed files (the traces and the two result files) and uses no request-time API, so Next can prerender
 * it. Whether the build does is shown by the route list of `next build`. The first screen is the Desk.
 */
export default function Page() {
  const rows = loadRecordings();
  const results = loadResults();
  return (
    <>
      <section className="intro" aria-label="What this is">
        <h1 className="intro__title">An agent drafts. A person signs off every write.</h1>
        <p className="intro__text">
          Maya, on call at the invented carrier Fernhill Freight, asks an agent to triage a bug.{" "}
          <span className="intro__more">
            It reads freely. Each write to the tracker, the board and the squad chat stops at a slip that shows the exact arguments, and
            nothing is sent until you approve, edit or reject it. Press Run on the Desk to start with a recorded run.
          </span>
        </p>
      </section>
      <Tabs
        tabs={[
          { id: "desk", label: "Desk", panel: <Desk recordings={deskRecordings(rows)} /> },
          { id: "recordings", label: "Recordings", panel: <RunsTab recordings={rows} results={results} /> },
          { id: "policy", label: "Policy", panel: <PolicyTab injectionAddress={INJECTION_ADDRESS} /> },
          { id: "about", label: "About", panel: <AboutTab /> },
        ]}
      />
    </>
  );
}
