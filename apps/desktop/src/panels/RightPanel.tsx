import { Suspense, lazy, useEffect, useMemo } from "react";

import { Button } from "@/components/ui/button";
import { useAppStore } from "@/state/useAppStore";

const AgentPanel = lazy(() => import("@/panels/AgentPanel").then((module) => ({ default: module.AgentPanel })));
const TimelinePanel = lazy(() => import("@/panels/TimelinePanel").then((module) => ({ default: module.TimelinePanel })));
const PreviewPanel = lazy(() => import("@/panels/PreviewPanel").then((module) => ({ default: module.PreviewPanel })));
const GitPanel = lazy(() => import("@/panels/GitPanel").then((module) => ({ default: module.GitPanel })));
const PermissionsPanel = lazy(() =>
  import("@/panels/PermissionsPanel").then((module) => ({ default: module.PermissionsPanel }))
);
const SettingsPanel = lazy(() => import("@/panels/SettingsPanel").then((module) => ({ default: module.SettingsPanel })));
const AuditPanel = lazy(() => import("@/panels/AuditPanel").then((module) => ({ default: module.AuditPanel })));
const DiagnosticsPanel = lazy(() =>
  import("@/panels/DiagnosticsPanel").then((module) => ({ default: module.DiagnosticsPanel }))
);
const SkillsPanel = lazy(() => import("@/panels/SkillsPanel").then((module) => ({ default: module.SkillsPanel })));

type RightPanelProps = {
  refreshTree: () => Promise<void>;
  openFile: (path: string) => Promise<void>;
};

const coreTabs = [
  { id: "agent", label: "Agent" },
  { id: "timeline", label: "Timeline" },
  { id: "preview", label: "Preview" },
  { id: "diagnostics", label: "Diagnostics" }
] as const;

const advancedTabs = [
  { id: "git", label: "Git" },
  { id: "permissions", label: "Permissions" },
  { id: "settings", label: "Settings" },
  { id: "audit", label: "Audit" },
  { id: "skills", label: "Skills" }
] as const;

export function RightPanel({ refreshTree, openFile }: RightPanelProps) {
  const rightPanelTab = useAppStore((state) => state.rightPanelTab);
  const setRightPanelTab = useAppStore((state) => state.setRightPanelTab);
  const focusMode = useAppStore((state) => state.focusMode);
  const showAdvancedPanels = useAppStore((state) => state.showAdvancedPanels);
  const toggleShowAdvancedPanels = useAppStore((state) => state.toggleShowAdvancedPanels);
  const recordPerformanceMetric = useAppStore((state) => state.recordPerformanceMetric);
  const tabs = useMemo(
    () => (focusMode && !showAdvancedPanels ? coreTabs : [...coreTabs, ...advancedTabs]),
    [focusMode, showAdvancedPanels]
  );
  const activeTab = tabs.find((tab) => tab.id === rightPanelTab) || tabs[0];

  useEffect(() => {
    if (tabs.some((tab) => tab.id === rightPanelTab)) return;
    setRightPanelTab(coreTabs[0].id);
  }, [rightPanelTab, setRightPanelTab, tabs]);

  useEffect(() => {
    const startedAt = performance.now();
    const frameId = window.requestAnimationFrame(() => {
      recordPerformanceMetric("panel_switch_ms", performance.now() - startedAt);
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [recordPerformanceMetric, rightPanelTab]);

  return (
    <div className="panel-surface border-l border-white/5">
      <div className="panel-header">
        <div className="mb-2 flex items-start justify-between gap-3">
          <div>
            <div className="panel-kicker">Context</div>
            <div className="panel-title">{activeTab.label}</div>
            <div className="panel-subtitle">Agent, preview, diagnostics, and trust controls in one rail.</div>
          </div>
          <div className="flex items-center gap-1.5">
            {focusMode && (
              <Button onClick={() => toggleShowAdvancedPanels()}>
                {showAdvancedPanels ? "Core Only" : "More"}
              </Button>
            )}
          </div>
        </div>
        <div className="tab-strip flex-wrap">
          {coreTabs.map((tab) => (
            <button
              key={tab.id}
              className={`panel-tab text-[11px] ${tab.id === rightPanelTab ? "active" : ""}`}
              onClick={() => setRightPanelTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        {tabs.some((tab) => advancedTabs.some((advanced) => advanced.id === tab.id)) && (
          <div className="mt-2 tab-strip flex-wrap">
            {advancedTabs
              .filter((tab) => tabs.some((visible) => visible.id === tab.id))
              .map((tab) => (
                <button
                  key={tab.id}
                  className={`panel-tab text-[11px] ${tab.id === rightPanelTab ? "active" : ""}`}
                  onClick={() => setRightPanelTab(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
          </div>
        )}
      </div>

      <div className="min-h-0 flex-1">
        <Suspense fallback={<div className="p-2 text-xs text-muted">Loading panel...</div>}>
          {rightPanelTab === "agent" && <AgentPanel refreshTree={refreshTree} openFile={openFile} />}
          {rightPanelTab === "timeline" && <TimelinePanel />}
          {rightPanelTab === "preview" && <PreviewPanel />}
          {rightPanelTab === "diagnostics" && <DiagnosticsPanel />}
          {rightPanelTab === "git" && <GitPanel />}
          {rightPanelTab === "permissions" && <PermissionsPanel />}
          {rightPanelTab === "settings" && <SettingsPanel />}
          {rightPanelTab === "audit" && <AuditPanel />}
          {rightPanelTab === "skills" && <SkillsPanel />}
        </Suspense>
      </div>
    </div>
  );
}
