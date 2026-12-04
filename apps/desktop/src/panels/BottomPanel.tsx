import { Suspense, lazy } from "react";

import { useAppStore } from "@/state/useAppStore";

const TerminalPanel = lazy(() =>
  import("@/panels/TerminalPanel").then((module) => ({ default: module.TerminalPanel }))
);
const ProblemsPanel = lazy(() =>
  import("@/panels/ProblemsPanel").then((module) => ({ default: module.ProblemsPanel }))
);
const RunLogsPanel = lazy(() =>
  import("@/panels/RunLogsPanel").then((module) => ({ default: module.RunLogsPanel }))
);

const tabs = [
  { id: "terminal", label: "Terminal" },
  { id: "problems", label: "Problems" },
  { id: "run_logs", label: "Run Logs" }
] as const;

export function BottomPanel() {
  const bottomPanelTab = useAppStore((state) => state.bottomPanelTab);
  const setBottomPanelTab = useAppStore((state) => state.setBottomPanelTab);
  const terminalTabs = useAppStore((state) => state.terminalTabs);
  const timeline = useAppStore((state) => state.timeline);
  const problemsCount = timeline.filter((entry) => entry.status === "failed" || entry.status === "blocked").length;

  return (
    <div className="panel-surface border-t border-white/5">
      <div className="panel-header">
        <div className="mb-2 flex items-start justify-between gap-3">
          <div>
            <div className="panel-kicker">Runtime</div>
            <div className="panel-title">Terminals, problems, and run logs</div>
            <div className="panel-subtitle">Keep execution visible without leaving the workspace.</div>
          </div>
          <div className="flex items-center gap-2 text-[11px] text-muted">
            <span className="metric-badge">{terminalTabs.length} terminals</span>
            <span className={`metric-badge ${problemsCount ? "text-warn" : "text-good"}`}>{problemsCount} problems</span>
          </div>
        </div>
        <div className="tab-strip">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              className={`panel-tab text-[11px] ${tab.id === bottomPanelTab ? "active" : ""}`}
              onClick={() => setBottomPanelTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1">
        <Suspense fallback={<div className="p-2 text-xs text-muted">Loading panel...</div>}>
          {bottomPanelTab === "terminal" && <TerminalPanel />}
          {bottomPanelTab === "problems" && <ProblemsPanel />}
          {bottomPanelTab === "run_logs" && <RunLogsPanel />}
        </Suspense>
      </div>
    </div>
  );
}
