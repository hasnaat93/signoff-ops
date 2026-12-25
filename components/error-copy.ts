import type { DeskError } from "./types.ts";

export interface ErrorCopy {
  title: string;
  body: string;
  /** which control to offer */
  action: "new-run" | "retry" | "none";
}

const STALE = "This saved run was modified or came from another deployment. Start a new run.";

/** The text the Desk shows for each error code. The server's own message, if any, is shown as plain text under it. */
export function errorCopy(error: DeskError): ErrorCopy {
  switch (error.code) {
    case "bad_seal":
    case "old_version":
      return { title: "Saved run not accepted", body: STALE, action: "new-run" };
    case "too_large":
      return { title: "Run too large", body: "This run grew past the size limit for saved state. Start a new run.", action: "new-run" };
    case "rate_limited": {
      const s = error.retryAfterSeconds;
      return {
        title: "Too many requests",
        body: s !== undefined ? `Too many requests. Try again in ${s} seconds.` : "Too many requests. Try again in a moment.",
        action: "retry",
      };
    }
    case "offline":
      return { title: "No connection", body: "No connection. Your run is kept in this browser. Try again.", action: "retry" };
    case "not_configured":
      return { title: "Server not configured", body: "The server is missing its signing secret, so it cannot run anything yet.", action: "none" };
    case "forbidden_origin":
    case "unsupported_media_type":
    case "bad_request":
      return { title: "Request refused", body: "The server refused this request.", action: "retry" };
    case "internal":
      return { title: "Server error", body: "The server hit an error. Your run is kept. Try again.", action: "retry" };
  }
}
