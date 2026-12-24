"use client";

import { useState } from "react";
import { WHOLE_ARGS_FIELD, buildArgs, checkField, fieldsFromSchema } from "./edit-form.ts";
import type { FormField } from "./edit-form.ts";
import "./desk.css";

export interface EditFormProps {
  schema: unknown;
  args: unknown;
  idPrefix: string;
  busy?: boolean;
  canHold: boolean;
  onSubmit(args: Record<string, unknown>, hold: boolean): void;
  onCancel(): void;
}

function Control({ field, value, invalid, describedBy, id, onChange }: {
  field: FormField;
  value: string;
  invalid: boolean;
  describedBy: string;
  id: string;
  onChange(v: string): void;
}) {
  const common = { id, "aria-invalid": invalid || undefined, "aria-describedby": describedBy || undefined } as const;
  switch (field.kind) {
    case "enum":
      return (
        <select {...common} value={value} onChange={(e) => onChange(e.target.value)}>
          {field.required ? null : <option value="">(not set)</option>}
          {(field.options ?? []).map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      );
    case "boolean":
      return (
        <input {...common} type="checkbox" checked={value === "true"} onChange={(e) => onChange(e.target.checked ? "true" : "false")} />
      );
    case "text":
      return <textarea {...common} rows={6} value={value} onChange={(e) => onChange(e.target.value)} />;
    case "lines":
      return <textarea {...common} rows={4} value={value} onChange={(e) => onChange(e.target.value)} />;
    case "json":
      return <textarea {...common} className="mono" rows={6} spellCheck={false} value={value} onChange={(e) => onChange(e.target.value)} />;
    case "number":
    case "integer":
      return <input {...common} type="text" inputMode={field.kind === "integer" ? "numeric" : "decimal"} value={value} onChange={(e) => onChange(e.target.value)} />;
    default:
      return <input {...common} type="text" value={value} onChange={(e) => onChange(e.target.value)} />;
  }
}

/** Arguments as form fields generated from the tool's input schema. Submit returns the full argument object. */
export function EditForm({ schema, args, idPrefix, busy, canHold, onSubmit, onCancel }: EditFormProps) {
  const fields = fieldsFromSchema(schema, args);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(fields.map((f) => [f.name, f.initial])));
  const [errors, setErrors] = useState<Record<string, string>>({});

  const idFor = (f: FormField) => `${idPrefix}-f-${f.name === WHOLE_ARGS_FIELD ? "args" : f.name}`;

  function change(f: FormField, v: string) {
    setValues((cur) => ({ ...cur, [f.name]: v }));
    const err = checkField(f, v);
    setErrors((cur) => {
      const next = { ...cur };
      if (err) next[f.name] = err;
      else delete next[f.name];
      return next;
    });
  }

  function submit(hold: boolean) {
    const built = buildArgs(fields, values, args);
    setErrors(built.errors);
    const first = fields.find((f) => built.errors[f.name]);
    if (first) {
      document.getElementById(idFor(first))?.focus();
      return;
    }
    onSubmit(built.args, hold);
  }

  return (
    <form
      className="editform"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit(false);
      }}
    >
      <p className="label">Edit arguments</p>
      <p className="muted editform__note">The approval hash changes when the arguments do. Policy checks the edited arguments again.</p>
      {fields.map((f) => {
        const id = idFor(f);
        const err = errors[f.name];
        const describedBy = [f.hint ? `${id}-hint` : "", err ? `${id}-err` : ""].filter(Boolean).join(" ");
        const isBool = f.kind === "boolean";
        return (
          <div key={f.name} className={`field${isBool ? " field--inline" : ""}`}>
            <label htmlFor={id} className="field__label">
              <span className="mono">{f.label}</span>
              {f.required ? <span className="muted"> (required)</span> : null}
            </label>
            <Control field={f} value={values[f.name] ?? f.initial} invalid={Boolean(err)} describedBy={describedBy} id={id} onChange={(v) => change(f, v)} />
            {f.hint ? (
              <p id={`${id}-hint`} className="field__hint muted">
                {f.hint}
              </p>
            ) : null}
            {err ? (
              <p id={`${id}-err`} className="field__error" role="alert">
                {err}
              </p>
            ) : null}
          </div>
        );
      })}
      <div className="slip__actions">
        <button type="submit" className="btn btn--primary btn--main" disabled={busy}>
          Apply edit and approve
        </button>
        {canHold ? (
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => submit(true)}>
            Apply edit and hold
          </button>
        ) : null}
        <button type="button" className="btn btn--main" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
