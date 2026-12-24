import { AboutTab } from "../components/AboutTab.tsx";
import { Desk } from "../components/Desk.tsx";
import { Tabs } from "../components/Tabs.tsx";

function Placeholder({ name }: { name: string }) {
  return (
    <section className="placeholder" data-placeholder={name.toLowerCase()}>
      <h2>{name}</h2>
      <p>Placeholder: the {name} tab is added in a later step of the build.</p>
    </section>
  );
}

export default function Page() {
  return (
    <>
      <h1 className="visually-hidden">signoff-ops: an agent drafts, a host gates every write</h1>
      <Tabs
        tabs={[
          { id: "desk", label: "Desk", panel: <Desk /> },
          { id: "recordings", label: "Recordings", panel: <Placeholder name="Recordings" /> },
          { id: "policy", label: "Policy", panel: <Placeholder name="Policy" /> },
          { id: "about", label: "About", panel: <AboutTab /> },
        ]}
      />
    </>
  );
}
