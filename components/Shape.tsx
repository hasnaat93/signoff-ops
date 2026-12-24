/** Small status shapes. State is always carried by a text label too: shape and label, never colour alone. */
export type ShapeKind = "circle" | "half" | "dot" | "check" | "cross" | "dash" | "square" | "triangle" | "diamond";

export function Shape({ kind, className }: { kind: ShapeKind; className?: string }) {
  const common = { viewBox: "0 0 12 12", width: 12, height: 12, "aria-hidden": true, focusable: false, className: `shape${className ? ` ${className}` : ""}` } as const;
  const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.6 } as const;
  switch (kind) {
    case "circle":
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="4.4" {...stroke} />
        </svg>
      );
    case "half":
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="4.4" {...stroke} />
          <path d="M6 1.6 A4.4 4.4 0 0 1 6 10.4 Z" fill="currentColor" />
        </svg>
      );
    case "dot":
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="4.6" fill="currentColor" />
        </svg>
      );
    case "check":
      return (
        <svg {...common}>
          <path d="M1.8 6.4 L4.8 9.4 L10.4 2.8" {...stroke} />
        </svg>
      );
    case "cross":
      return (
        <svg {...common}>
          <path d="M2.2 2.2 L9.8 9.8 M9.8 2.2 L2.2 9.8" {...stroke} />
        </svg>
      );
    case "dash":
      return (
        <svg {...common}>
          <path d="M2 6 H10" {...stroke} />
        </svg>
      );
    case "square":
      return (
        <svg {...common}>
          <rect x="2" y="2" width="8" height="8" fill="currentColor" />
        </svg>
      );
    case "triangle":
      return (
        <svg {...common}>
          <path d="M6 1.4 L11 10.4 H1 Z" {...stroke} />
        </svg>
      );
    case "diamond":
      return (
        <svg {...common}>
          <path d="M6 1 L11 6 L6 11 L1 6 Z" fill="currentColor" />
        </svg>
      );
  }
}
