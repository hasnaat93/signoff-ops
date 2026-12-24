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
      <h1 className="visually-hidden">signoff-ops: an agent drafts, a host gates every write</h1>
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
