import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "signoff-ops",
  description:
    "An agent that drafts and a host that gates the writes: approvals bound to arguments, idempotent retries, a hash-chained journal. Synthetic data.",
  openGraph: {
    title: "signoff-ops",
    description: "Gated, idempotent, auditable agent writes over MCP. Synthetic data, portfolio project by Hasnat Ahmed.",
  },
  icons: { icon: "/favicon.svg" },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
