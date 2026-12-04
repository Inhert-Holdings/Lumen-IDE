import { useEffect, useMemo, useState } from "react";

import { LM_STUDIO_PRESET, NEMO_CLAW_PRESET, OLLAMA_PRESET, type LlmConfig, type Provider } from "@lumen/llm-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAppStore } from "@/state/useAppStore";

type ConfigTarget = "main" | "helper";

const TRUST_PRESET_CAPABILITIES: Array<{
  preset: LlmConfig["permissionPreset"];
  label: string;
  capabilities: string;
}> = [
  { preset: "read_only", label: "Read Only", capabilities: "Read/list/search + status only" },
  { preset: "local_edit_only", label: "Local Edit Only", capabilities: "Read + propose/apply local file edits" },
  { preset: "local_build_mode", label: "Local Build Mode", capabilities: "Edits + local commands + preview controls" },
  { preset: "preview_operator", label: "Preview Operator", capabilities: "Preview start/connect/snapshot/click/type/press" },
  { preset: "git_operator", label: "Git Operator", capabilities: "Git stage/unstage/commit/push (online gated)" },
  { preset: "full_local_workspace", label: "Full Local Workspace", capabilities: "All local actions, approval-gated by risk" },
  { preset: "trusted_workspace_profile", label: "Trusted Workspace", capabilities: "All local actions, fewer prompts except risky" }
];

export function SettingsPanel() {
  const settings = useAppStore((state) => state.settings);
  const setSettings = useAppStore((state) => state.setSettings);

  const [draft, setDraft] = useState<LlmConfig>(settings);
  const [status, setStatus] = useState("");
  const [saving, setSaving] = useState(false);
  const [working, setWorking] = useState(false);

  const modelOptions = useMemo(
    () => Array.from(new Set([...(draft.recentModels || []), draft.model].filter(Boolean))).slice(0, 20),
    [draft.model, draft.recentModels]
  );

  const helperModelOptions = useMemo(
    () => Array.from(new Set([...(draft.helperRecentModels || []), draft.helperModel, draft.model].filter(Boolean))).slice(0, 20),
    [draft.helperModel, draft.helperRecentModels, draft.model]
  );

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  const applyPreset = (target: ConfigTarget, preset: "lmstudio" | "ollama") => {
    const base = preset === "lmstudio" ? LM_STUDIO_PRESET : OLLAMA_PRESET;
    if (target === "main") {
      setDraft((prev) => ({ ...prev, ...base }));
      return;
    }

    setDraft((prev) => ({
      ...prev,
      helperProvider: base.provider,
      helperBaseUrl: base.baseUrl,
      helperModel: preset === "lmstudio" ? "Qwen2.5-Coder-1.5B-Instruct" : "qwen2.5-coder:1.5b",
      helperApiKey: ""
    }));
  };

  const applyNemoClawPreset = () => {
    setDraft((prev) => ({
      ...prev,
      ...NEMO_CLAW_PRESET,
      recentModels: Array.from(new Set([NEMO_CLAW_PRESET.model || prev.model, ...prev.recentModels].filter(Boolean))).slice(0, 20),
      helperRecentModels: Array.from(new Set([NEMO_CLAW_PRESET.helperModel || prev.helperModel, ...prev.helperRecentModels].filter(Boolean))).slice(0, 20),
      helperTaskPreset: "terminal_first"
    }));
  };

  const connectionFor = (target: ConfigTarget) => {
    if (target === "main" || draft.helperUsesMainConnection) {
      return {
        provider: draft.provider,
        baseUrl: draft.baseUrl,
        model: target === "main" ? draft.model : draft.helperModel,
        apiKey: draft.apiKey
      };
    }

    return {
      provider: draft.helperProvider,
      baseUrl: draft.helperBaseUrl,
      model: draft.helperModel,
      apiKey: draft.helperApiKey
    };
  };

  const save = async () => {
    setSaving(true);
    setStatus("");
    try {
      const saved = await window.lumen.settings.save(draft);
      await window.lumen.policy.setPreset({ preset: saved.permissionPreset });
      setSettings(saved);
      setDraft(saved);
      setStatus("Saved ✅");
    } catch (error) {
      setStatus(error instanceof Error ? `Failed ❌ ${error.message}` : "Failed ❌");
    } finally {
      setSaving(false);
    }
  };

  const testConnection = async (target: ConfigTarget) => {
    setStatus(`Testing ${target} model...`);
    try {
      const current = connectionFor(target);
      const result = await window.lumen.llm.test({
        baseUrl: current.baseUrl,
        model: current.model,
        apiKey: current.apiKey
      });
      if (result.ok) {
        setDraft((prev) => {
          if (target === "main") {
            return {
              ...prev,
              model: result.modelUsed || prev.model,
              recentModels: Array.from(new Set([result.modelUsed || "", ...prev.recentModels].filter(Boolean))).slice(0, 20)
            };
          }

          return {
            ...prev,
            helperModel: result.modelUsed || prev.helperModel,
            helperRecentModels: Array.from(new Set([result.modelUsed || "", ...prev.helperRecentModels].filter(Boolean))).slice(0, 20)
          };
        });
        setStatus(result.note ? `${target} connected ✅ ${result.note}` : `${target} connected ✅`);
      } else {
        setStatus(`${target} failed ❌`);
      }
    } catch (error) {
      setStatus(error instanceof Error ? `Failed ❌ ${error.message}` : "Failed ❌");
    }
  };

  const refreshModels = async (target: ConfigTarget) => {
    setWorking(true);
    try {
      const current = connectionFor(target);
      const result = await window.lumen.llm.listModels({
        baseUrl: current.baseUrl,
        model: current.model,
        apiKey: current.apiKey,
        provider: current.provider
      });
      if (!result.models.length) {
        setStatus(`No local ${target} models found.`);
        return;
      }

      setDraft((prev) =>
        target === "main"
          ? {
              ...prev,
              recentModels: Array.from(new Set([...result.models, ...prev.recentModels])).slice(0, 20)
            }
          : {
              ...prev,
              helperRecentModels: Array.from(new Set([...result.models, ...prev.helperRecentModels])).slice(0, 20)
            }
      );
      setStatus(`Found ${result.models.length} ${target} model(s).`);
    } catch (error) {
      setStatus(error instanceof Error ? `Failed ❌ ${error.message}` : "Failed ❌");
    } finally {
      setWorking(false);
    }
  };

  const installModel = async (target: ConfigTarget) => {
    const current = connectionFor(target);
    if (!draft.onlineMode) {
      setStatus("Enable Online mode first to install models.");
      return;
    }
    if (!window.confirm(`Download ${target} model "${current.model}" now?`)) return;

    setWorking(true);
    setStatus(`Installing ${current.model}...`);
    try {
      await window.lumen.llm.installModel({
        baseUrl: current.baseUrl,
        model: current.model,
        apiKey: current.apiKey,
        provider: current.provider
      });
      await refreshModels(target);
      setStatus(`Installed ✅ ${current.model}`);
    } catch (error) {
      setStatus(error instanceof Error ? `Failed ❌ ${error.message}` : "Failed ❌");
    } finally {
      setWorking(false);
    }
  };

  const providerSelect = (value: Provider, target: ConfigTarget) => {
    if (target === "main") {
      setDraft((prev) => ({ ...prev, provider: value }));
      return;
    }
    setDraft((prev) => ({ ...prev, helperProvider: value }));
  };

  return (
    <div className="lumen-scroll h-full overflow-auto p-3 text-xs">
      <div className="mb-3 flex items-center justify-between">
        <div className="text-[11px] uppercase tracking-wide text-muted">Lumen Settings</div>
        <div className="flex gap-1">
          <Button onClick={() => applyPreset("main", "lmstudio")}>LM Studio</Button>
          <Button onClick={() => applyPreset("main", "ollama")}>Ollama</Button>
          <Button onClick={applyNemoClawPreset}>NemoClaw</Button>
        </div>
      </div>

      <div className="space-y-3">
        <div className="rounded border border-border bg-black/20 p-2">
          <div className="mb-2 text-[11px] uppercase tracking-wide text-muted">Main Model</div>

          <label className="block">
            <div className="mb-1 text-muted">Provider</div>
            <select
              className="h-8 w-full rounded border border-border bg-black/20 px-2"
              value={draft.provider}
              onChange={(event) => providerSelect(event.target.value as Provider, "main")}
            >
              <option value="lmstudio">LM Studio</option>
              <option value="ollama">Ollama</option>
              <option value="custom">Custom</option>
            </select>
          </label>

          <label className="mt-2 block">
            <div className="mb-1 text-muted">Base URL</div>
            <Input value={draft.baseUrl} onChange={(event) => setDraft((prev) => ({ ...prev, baseUrl: event.target.value }))} />
          </label>

          <label className="mt-2 block">
            <div className="mb-1 text-muted">Main Model Picker</div>
            <Input
              list="lumen-models"
              value={draft.model}
              onChange={(event) => setDraft((prev) => ({ ...prev, model: event.target.value }))}
            />
            <datalist id="lumen-models">
              {modelOptions.map((model) => (
                <option key={model} value={model} />
              ))}
            </datalist>
          </label>

          <label className="mt-2 block">
            <div className="mb-1 text-muted">API Key (optional)</div>
            <Input
              type="password"
              value={draft.apiKey}
              onChange={(event) => setDraft((prev) => ({ ...prev, apiKey: event.target.value }))}
              placeholder="Leave blank for local server without auth"
            />
          </label>

          <div className="mt-2 flex gap-2">
            <Button onClick={() => void testConnection("main")} disabled={working}>
              Test Main
            </Button>
            <Button onClick={() => void refreshModels("main")} disabled={working}>
              Refresh Main
            </Button>
            <Button onClick={() => void installModel("main")} disabled={working}>
              Install Main
            </Button>
          </div>
        </div>

        <div className="rounded border border-border bg-black/20 p-2">
          <div className="mb-2 flex items-center justify-between">
            <div className="text-[11px] uppercase tracking-wide text-muted">Helper Model</div>
            <div className="flex gap-1">
              <Button onClick={() => applyPreset("helper", "lmstudio")}>LM Studio</Button>
              <Button onClick={() => applyPreset("helper", "ollama")}>Ollama</Button>
            </div>
          </div>

          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={draft.helperEnabled}
              onChange={(event) => setDraft((prev) => ({ ...prev, helperEnabled: event.target.checked }))}
            />
            <span>Enable lightweight helper model for side jobs</span>
          </label>

          <label className="mt-2 flex items-center gap-2">
            <input
              type="checkbox"
              checked={draft.helperUsesMainConnection}
              onChange={(event) => setDraft((prev) => ({ ...prev, helperUsesMainConnection: event.target.checked }))}
            />
            <span>Helper uses same runtime as main model</span>
          </label>

          <label className="mt-2 block">
            <div className="mb-1 text-muted">Helper Task Preset</div>
            <select
              className="h-8 w-full rounded border border-border bg-black/20 px-2"
              value={draft.helperTaskPreset}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, helperTaskPreset: event.target.value as LlmConfig["helperTaskPreset"] }))
              }
            >
              <option value="general">General</option>
              <option value="terminal_first">Terminal First</option>
              <option value="browser_first">Browser First</option>
              <option value="repo_first">Repo First</option>
              <option value="transcript_first">Transcript First</option>
            </select>
          </label>

          <label className="mt-2 block">
            <div className="mb-1 text-muted">Helper Model Picker</div>
            <Input
              list="lumen-helper-models"
              value={draft.helperModel}
              onChange={(event) => setDraft((prev) => ({ ...prev, helperModel: event.target.value }))}
              placeholder="qwen2.5-coder:1.5b"
            />
            <datalist id="lumen-helper-models">
              {helperModelOptions.map((model) => (
                <option key={model} value={model} />
              ))}
            </datalist>
          </label>

          {!draft.helperUsesMainConnection && (
            <>
              <label className="mt-2 block">
                <div className="mb-1 text-muted">Helper Provider</div>
                <select
                  className="h-8 w-full rounded border border-border bg-black/20 px-2"
                  value={draft.helperProvider}
                  onChange={(event) => providerSelect(event.target.value as Provider, "helper")}
                >
                  <option value="lmstudio">LM Studio</option>
                  <option value="ollama">Ollama</option>
                  <option value="custom">Custom</option>
                </select>
              </label>

              <label className="mt-2 block">
                <div className="mb-1 text-muted">Helper Base URL</div>
                <Input
                  value={draft.helperBaseUrl}
                  onChange={(event) => setDraft((prev) => ({ ...prev, helperBaseUrl: event.target.value }))}
                />
              </label>

              <label className="mt-2 block">
                <div className="mb-1 text-muted">Helper API Key (optional)</div>
                <Input
                  type="password"
                  value={draft.helperApiKey}
                  onChange={(event) => setDraft((prev) => ({ ...prev, helperApiKey: event.target.value }))}
                />
              </label>
            </>
          )}

          <div className="mt-2 text-[11px] text-muted">
            Recommended lightweight helper: `tinyllama:1.1b` for NemoClaw or `qwen2.5-coder:1.5b` for broader helper work
          </div>

          <div className="mt-2 rounded border border-border/70 bg-black/25 p-2 text-[11px] text-muted">
            NemoClaw keeps the agent local-first, policy-gated, and skill-aware. It changes model routing and prompt policy together.
          </div>

          <div className="mt-2 flex gap-2">
            <Button onClick={() => void testConnection("helper")} disabled={working || !draft.helperEnabled}>
              Test Helper
            </Button>
            <Button onClick={() => void refreshModels("helper")} disabled={working || !draft.helperEnabled}>
              Refresh Helper
            </Button>
            <Button onClick={() => void installModel("helper")} disabled={working || !draft.helperEnabled}>
              Install Helper
            </Button>
          </div>
        </div>

        <div className="rounded border border-border bg-black/20 p-2">
          <div className="mb-2 text-[11px] uppercase tracking-wide text-muted">Runtime</div>

          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={draft.onlineMode}
              onChange={(event) => setDraft((prev) => ({ ...prev, onlineMode: event.target.checked }))}
            />
            <span>Online mode (OFF by default)</span>
          </label>

          <label className="mt-2 block">
            <div className="mb-1 text-muted">Trust Preset</div>
            <select
              className="h-8 w-full rounded border border-border bg-black/20 px-2"
              value={draft.permissionPreset}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  permissionPreset: event.target.value as LlmConfig["permissionPreset"]
                }))
              }
            >
              <option value="read_only">Read Only</option>
              <option value="local_edit_only">Local Edit Only</option>
              <option value="local_build_mode">Local Build Mode</option>
              <option value="preview_operator">Preview Operator</option>
              <option value="git_operator">Git Operator</option>
              <option value="full_local_workspace">Full Local Workspace</option>
              <option value="trusted_workspace_profile">Trusted Workspace Profile</option>
            </select>
          </label>

          <label className="mt-2 block">
            <div className="mb-1 text-muted">Agent Skill Profile</div>
            <select
              className="h-8 w-full rounded border border-border bg-black/20 px-2"
              value={draft.agentProfile}
              onChange={(event) => setDraft((prev) => ({ ...prev, agentProfile: event.target.value as LlmConfig["agentProfile"] }))}
            >
              <option value="general">General</option>
              <option value="nemoclaw">NemoClaw</option>
            </select>
          </label>

          <div className="mt-2 rounded border border-border/70 bg-black/25 p-2 text-[11px]">
            <div className="mb-1 uppercase tracking-wide text-muted">Preset Capabilities</div>
            <div className="space-y-1.5">
              {TRUST_PRESET_CAPABILITIES.map((row) => (
                <div
                  key={row.preset}
                  className={`rounded border px-2 py-1 ${
                    draft.permissionPreset === row.preset
                      ? "border-accent/50 bg-accent/10 text-text"
                      : "border-border/70 bg-black/15 text-muted"
                  }`}
                >
                  <div className="font-medium">{row.label}</div>
                  <div>{row.capabilities}</div>
                </div>
              ))}
            </div>
          </div>

          <label className="mt-2 flex items-center gap-2">
            <input
              type="checkbox"
              checked={draft.compactMode}
              onChange={(event) => setDraft((prev) => ({ ...prev, compactMode: event.target.checked }))}
            />
            <span>Compact mode</span>
          </label>

          <label className="mt-2 flex items-center gap-2">
            <input
              type="checkbox"
              checked={draft.lowResourceMode}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  lowResourceMode: event.target.checked,
                  helperEnabled: event.target.checked ? false : prev.helperEnabled
                }))
              }
            />
            <span>Low Resource Mode (disables helper + lighter polling/indexing)</span>
          </label>

          <label className="mt-2 flex items-center gap-2">
            <input
              type="checkbox"
              checked={draft.autoManageLocalRuntime}
              onChange={(event) => setDraft((prev) => ({ ...prev, autoManageLocalRuntime: event.target.checked }))}
            />
            <span>Auto-manage local runtime (no extra UI windows)</span>
          </label>

          <label className="mt-2 block">
            <div className="mb-1 text-muted">Auto-stop runtime after idle (minutes)</div>
            <Input
              type="number"
              min={1}
              max={240}
              value={draft.autoStopMinutes}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  autoStopMinutes: Math.max(1, Number(event.target.value) || 1)
                }))
              }
            />
          </label>
        </div>

        <div className="flex gap-2 pt-1">
          <Button onClick={() => void save()} disabled={saving}>
            Save Settings
          </Button>
          <Button
            onClick={() => {
              void window.lumen.policy
                .setPreset({ preset: draft.permissionPreset })
                .then(() => setStatus(`Preset applied: ${draft.permissionPreset}`))
                .catch((error) => setStatus(error instanceof Error ? `Failed ❌ ${error.message}` : "Failed ❌"));
            }}
            disabled={saving}
          >
            Apply Trust Preset
          </Button>
          <Button
            onClick={() => {
              void window.lumen.runtime.setLowResourceMode({ enabled: draft.lowResourceMode });
            }}
            disabled={saving}
          >
            Apply Runtime Mode
          </Button>
        </div>

        <div className="text-[11px] text-muted">{status}</div>
      </div>
    </div>
  );
}
