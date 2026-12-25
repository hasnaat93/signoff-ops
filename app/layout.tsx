import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "signoff-ops: an agent drafts, a person signs off every write",
  description:
    "An agent that drafts and a host that gates the writes: approvals bound to arguments, idempotent retries, a hash-chained journal. Synthetic data.",
  openGraph: {
    title: "signoff-ops: an agent drafts, a person signs off every write",
    description: "Gated, idempotent, auditable agent writes over MCP. Synthetic data, portfolio project by Hasnat Ahmed.",
    type: "website",
    siteName: "signoff-ops",
  },
  icons: { icon: "/favicon.svg" },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#f2f4f6",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main">
          Skip to the Desk
        </a>
        <header className="topbar">
          <span className="wordmark">signoff-ops</span>
          <span className="tag-synthetic">SYNTHETIC DATA</span>
        </header>
        <main id="main" className="page-main">
          {children}
        </main>
        <footer className="site-footer">
          Portfolio project by Hasnat Ahmed · synthetic data ·{" "}
          <a href="https://github.com/hasnaat93/signoff-ops">source on GitHub</a>
        </footer>
      </body>
    </html>
  );
}
