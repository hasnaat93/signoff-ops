import type { EffectView } from "../src/domain/view.ts";
import { ScrollBox } from "./ScrollBox.tsx";
import "./desk.css";

const SERVER_TITLES: Record<string, string> = { board: "Board tasks", notify: "Notify messages", tracker: "Tracker comments" };
const ORDER = ["board", "notify", "tracker"];

export function EffectsPanel({ effects, effectCounts }: { effects: EffectView[]; effectCounts: Record<string, number> }) {
  const servers = [...ORDER, ...[...new Set(effects.map((e) => e.server))].filter((s) => !ORDER.includes(s))];
  const counts = Object.entries(effectCounts);
  return (
    <div className="effects">
      {counts.length > 0 ? (
        <dl className="effects__counts">
          {counts.map(([tool, n]) => (
            <div key={tool} className="effects__count">
              <dt className="mono">{tool}</dt>
              <dd>
                {n} {n === 1 ? "effect" : "effects"}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="muted">No effects yet. A write shows up here only after the service records it.</p>
      )}
      {servers.map((server) => {
        const rows = effects.filter((e) => e.server === server);
        const title = SERVER_TITLES[server] ?? `${server} effects`;
        return (
          <section key={server} className="effects__server" aria-label={title}>
            <h3 className="label">{title}</h3>
            {rows.length === 0 ? (
              <p className="muted effects__none">None.</p>
            ) : (
              <ScrollBox label={title}>
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">#</th>
                      <th scope="col">Tool</th>
                      <th scope="col">Record</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((e) => (
                      <tr key={e.seq}>
                        <td className="mono">{e.seq}</td>
                        <td className="mono">{e.tool}</td>
                        <td>
                          <span className="break">{e.summary}</span>
                          <br />
                          <span className="chip chip--mine">created by you in this session</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollBox>
            )}
          </section>
        );
      })}
    </div>
  );
}
