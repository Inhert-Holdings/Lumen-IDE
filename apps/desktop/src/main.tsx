import React from "react";
import ReactDOM from "react-dom/client";

import App from "./App";
import "./index.css";

const sendRendererDebugLog = (payload: {
  level?: "info" | "warn" | "error" | string;
  source?: string;
  message: string;
  meta?: Record<string, unknown>;
}) => {
  try {
    if (window?.lumen?.debug?.log) {
      void window.lumen.debug.log(payload).catch(() => {});
    }
  } catch {
    // Ignore renderer logging failures.
  }
};

window.addEventListener("error", (event) => {
  sendRendererDebugLog({
    level: "error",
    source: "renderer.error",
    message: event.message || "Renderer error",
    meta: {
      file: event.filename || "",
      line: event.lineno || 0,
      column: event.colno || 0,
      stack: event.error?.stack || ""
    }
  });
});

window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  const message = reason instanceof Error ? reason.message : String(reason || "Unhandled rejection");
  sendRendererDebugLog({
    level: "error",
    source: "renderer.unhandledrejection",
    message,
    meta: {
      stack: reason instanceof Error ? reason.stack || "" : ""
    }
  });
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
