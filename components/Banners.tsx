import type { BannerView } from "../src/domain/view.ts";
import { Shape } from "./Shape.tsx";
import type { ShapeKind } from "./Shape.tsx";
import { short8 } from "./format.ts";
import "./desk.css";

type Tone = "amber" | "red" | "info";

const KIND: Record<BannerView["kind"], { tone: Tone; label: string; shape: ShapeKind }> = {
  diverged: { tone: "amber", label: "Diverged from the recording", shape: "triangle" },
  edited: { tone: "amber", label: "Edited under a recording", shape: "triangle" },
  warning: { tone: "amber", label: "Warning", shape: "triangle" },
  crashed: { tone: "red", label: "Crashed", shape: "cross" },
  write_failed: { tone: "red", label: "Write failed", shape: "cross" },
  denied: { tone: "red", label: "Denied", shape: "cross" },
  stopped: { tone: "info", label: "Stopped", shape: "square" },
  info: { tone: "info", label: "Note", shape: "circle" },
};

export interface BannersProps {
  banners: BannerView[];
  diverged?: { stepId: string; expectedHash: string; actualHash: string };
}

/** Amber, red and info banners. Tone is carried by the label and the shape as well as the colour. */
export function Banners({ banners, diverged }: BannersProps) {
  if (banners.length === 0) return null;
  return (
    <div className="banners">
      {banners.map((b, i) => {
        const k = KIND[b.kind];
        return (
          <div key={i} className={`banner banner--${k.tone}`} data-kind={b.kind} role={k.tone === "red" ? "alert" : "status"}>
            <p className="banner__title">
              <Shape kind={k.shape} /> <strong>{k.label}</strong>
            </p>
            <p className="banner__text">{b.text}</p>
            {b.kind === "diverged" && diverged ? (
              <p className="banner__hashes mono">
                step {diverged.stepId}: recorded result {short8(diverged.expectedHash)}, live result {short8(diverged.actualHash)}
              </p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
