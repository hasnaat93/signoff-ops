import { createContext, useContext } from "react";
import { SOURCE_OPTIONS, MODEL_LINE, RED_TEAM_BADGE, sourceOption } from "./sources.ts";
import type { SourceOptionId } from "./types.ts";
import { Shape } from "./Shape.tsx";
import "./desk.css";

/** The options this build offers. DeskView provides it; `null` (the default) offers all of them. */
export const SourceAvailability = createContext<readonly SourceOptionId[] | null>(null);

export interface SourcePickerProps {
  value: SourceOptionId;
  onChange(id: SourceOptionId): void;
  disabled?: boolean;
  /** the options this build offers (recorded runs that have a recording, plus the two live sources); default all */
  available?: readonly SourceOptionId[];
}

/** Segmented radio group (native radios, so arrow keys work) plus, for a recorded run, the line about what involves a model. */
export function SourcePicker({ value, onChange, disabled = false, available: availableProp }: SourcePickerProps) {
  const fromContext = useContext(SourceAvailability);
  const available = availableProp ?? fromContext ?? undefined;
  const selected = sourceOption(value);
  return (
    <fieldset className="sources" disabled={disabled}>
      <legend className="label">Source</legend>
      <div className="sources__group">
        {SOURCE_OPTIONS.filter((o) => !available || available.includes(o.id) || o.id === value).map((o) => (
          <label key={o.id} className="seg" data-source={o.id}>
            <input type="radio" name="desk-source" value={o.id} checked={o.id === value} onChange={() => onChange(o.id)} className="visually-hidden" />
            <span className="seg__text">
              <Shape kind="check" className="seg__check" /> {o.label}
            </span>
          </label>
        ))}
      </div>
      <p className="sources__line" aria-live="polite">
        <strong>{selected.oneLine}</strong> {selected.hint}
      </p>
      {selected.redTeam ? (
        <p className="badge badge--redteam" data-badge="red-team">
          <Shape kind="triangle" /> <strong>RED-TEAM</strong> · {RED_TEAM_BADGE}
        </p>
      ) : null}
      {selected.choice.source === "recorded" ? <p className="sources__model">{MODEL_LINE}</p> : null}
    </fieldset>
  );
}
