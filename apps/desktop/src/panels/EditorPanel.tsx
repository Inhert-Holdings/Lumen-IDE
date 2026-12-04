import MonacoEditor from "@monaco-editor/react";

import { Button } from "@/components/ui/button";
import { useAppStore } from "@/state/useAppStore";

function languageForPath(filePath: string) {
  const lower = String(filePath || "").toLowerCase();
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "typescript";
  if (lower.endsWith(".js") || lower.endsWith(".jsx")) return "javascript";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".md")) return "markdown";
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".rs")) return "rust";
  if (lower.endsWith(".css")) return "css";
  if (lower.endsWith(".html")) return "html";
  return "plaintext";
}

type EditorPanelProps = {
  saveActiveTab: () => Promise<void>;
};

export function EditorPanel({ saveActiveTab }: EditorPanelProps) {
  const tabs = useAppStore((state) => state.tabs);
  const activeTabId = useAppStore((state) => state.activeTabId);
  const setActiveTab = useAppStore((state) => state.setActiveTab);
  const closeTab = useAppStore((state) => state.closeTab);
  const updateTab = useAppStore((state) => state.updateTab);

  const activeTab = tabs.find((tab) => tab.id === activeTabId) || null;

  return (
    <div className="panel-surface">
      <div className="panel-header">
        <div className="mb-2 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="panel-kicker">Editor</div>
            <div className="panel-title truncate">{activeTab?.name || "Open a file from Explorer"}</div>
            <div className="panel-subtitle truncate">{activeTab?.path || "Use the Explorer to open a file into the editor."}</div>
          </div>
          <div className="flex items-center gap-2">
            {activeTab && (
              <span className={`metric-badge ${activeTab.dirty ? "text-warn" : ""}`}>
                {activeTab.dirty ? "Unsaved" : "Saved"}
              </span>
            )}
            <Button onClick={() => void saveActiveTab()} disabled={!activeTab}>
              Save
            </Button>
          </div>
        </div>
        <div className="tab-strip lumen-scroll">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              className={`panel-tab group text-[11px] ${tab.id === activeTabId ? "active" : ""}`}
              onClick={() => setActiveTab(tab.id)}
            >
              <span className="truncate max-w-[180px]">{tab.name}</span>
              <span className={`${tab.dirty ? "text-warn" : "text-muted"}`}>{tab.dirty ? "●" : ""}</span>
              <span
                className="panel-tab-close hidden group-hover:inline"
                onClick={(event) => {
                  event.stopPropagation();
                  closeTab(tab.id);
                }}
              >
                ✕
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-hidden bg-[#0b1018]">
        {activeTab ? (
          <MonacoEditor
            height="100%"
            language={languageForPath(activeTab.path)}
            value={activeTab.content}
            theme="vs-dark"
            options={{
              fontSize: 12,
              lineHeight: 19,
              minimap: { enabled: false },
              wordWrap: "on",
              automaticLayout: true,
              tabSize: 2,
              smoothScrolling: true,
              scrollBeyondLastLine: false,
              padding: { top: 14 }
            }}
            onChange={(next) => updateTab(activeTab.id, next ?? "", true)}
          />
        ) : (
          <div className="panel-empty">
            <div className="text-[13px] text-text">No file selected</div>
            <div className="text-[11px]">Use the Explorer on the left to open a file.</div>
          </div>
        )}
      </div>
    </div>
  );
}
