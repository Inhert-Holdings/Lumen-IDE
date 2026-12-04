import { useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { SkillCatalog, SkillEntry, SkillSmokeTestResult } from "@/types/electron";

export function SkillsPanel() {
  const [catalog, setCatalog] = useState<SkillCatalog | null>(null);
  const [query, setQuery] = useState("");
  const [recommendations, setRecommendations] = useState<SkillEntry[]>([]);
  const [selected, setSelected] = useState<SkillEntry | null>(null);
  const [smokeTest, setSmokeTest] = useState<SkillSmokeTestResult | null>(null);
  const [status, setStatus] = useState("Loading skills catalog...");

  const refreshCatalog = async () => {
    setStatus("Refreshing skills catalog...");
    try {
      const next = await window.lumen.skills.refresh();
      setCatalog(next);
      setStatus(`Loaded ${next.totalSkills} skills.`);
      setSelected(next.skills[0] || null);
    } catch (error) {
      setStatus(error instanceof Error ? `Failed ❌ ${error.message}` : "Failed ❌");
    }
  };

  const updateRecommendations = async (nextQuery: string) => {
    setQuery(nextQuery);
    if (!nextQuery.trim()) {
      setRecommendations(catalog?.skills.slice(0, 18) || []);
      return;
    }
    try {
      const result = await window.lumen.skills.recommend({
        query: nextQuery,
        limit: 18,
        includeContent: false
      });
      setRecommendations(result.selected);
      if (result.selected.length) {
        setSelected(result.selected[0]);
      }
    } catch {
      setRecommendations(catalog?.skills.slice(0, 18) || []);
    }
  };

  const runSmokeTest = async () => {
    setStatus("Running skill smoke test...");
    try {
      const result = await window.lumen.skills.smokeTest();
      setSmokeTest(result);
      setStatus(result.ok ? `Smoke test passed ✅ ${result.passed}/${result.checked}` : `Smoke test failed ❌ ${result.failed}/${result.checked}`);
    } catch (error) {
      setStatus(error instanceof Error ? `Failed ❌ ${error.message}` : "Failed ❌");
    }
  };

  useEffect(() => {
    void refreshCatalog();
  }, []);

  useEffect(() => {
    if (!catalog) return;
    setRecommendations(catalog.skills.slice(0, 18));
    setSelected(catalog.skills[0] || null);
  }, [catalog]);

  const selectedSources = useMemo(() => catalog?.sources || [], [catalog]);

  return (
    <div className="lumen-scroll flex h-full flex-col gap-2 overflow-auto p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="text-[11px] uppercase tracking-wide text-muted">Skills Catalog</div>
          <div className="text-[11px] text-muted">{status}</div>
        </div>
        <div className="flex gap-1">
          <Button onClick={refreshCatalog}>Refresh</Button>
          <Button onClick={runSmokeTest}>Smoke Test</Button>
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        {selectedSources.map((source) => (
          <div key={source.id} className="rounded border border-border bg-black/20 p-2">
            <div className="text-[11px] uppercase tracking-wide text-muted">{source.label}</div>
            <div className="mt-1 text-sm text-text">{source.count} skills</div>
            <div className="mt-1 break-all text-[11px] text-muted">{source.installRoot}</div>
          </div>
        ))}
      </div>

      {smokeTest && (
        <div className="rounded border border-border bg-black/20 p-2">
          <div className="text-[11px] uppercase tracking-wide text-muted">Smoke Test</div>
          <div className="mt-1 text-sm text-text">
            {smokeTest.ok ? "All installed skills loaded cleanly." : `${smokeTest.failed} issue(s) found.`}
          </div>
          <div className="mt-1 text-[11px] text-muted">
            Checked {smokeTest.checked} · Passed {smokeTest.passed} · Failed {smokeTest.failed}
          </div>
          {!smokeTest.ok && (
            <div className="mt-2 space-y-1">
              {smokeTest.failures.slice(0, 4).map((failure) => (
                <div key={failure.id} className="rounded border border-border/80 bg-black/20 p-1.5 text-[11px] text-bad">
                  <div className="font-medium">{failure.id}</div>
                  <div className="text-muted">{failure.reason}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <label className="block">
        <div className="mb-1 text-[11px] uppercase tracking-wide text-muted">Search skills</div>
        <Input value={query} onChange={(event) => void updateRecommendations(event.target.value)} placeholder="frontend, browser, docs..." />
      </label>

      <div className="grid min-h-0 flex-1 gap-2 md:grid-cols-[1.05fr_0.95fr]">
        <div className="min-h-0 overflow-auto rounded border border-border bg-black/20 p-2">
          <div className="mb-2 text-[11px] uppercase tracking-wide text-muted">Matches</div>
          <div className="space-y-2">
            {recommendations.map((skill) => (
              <button
                key={skill.id}
                className={`w-full rounded border px-2 py-2 text-left transition ${
                  selected?.id === skill.id ? "border-accent bg-accent/10" : "border-border/80 bg-black/10 hover:border-accent/40"
                }`}
                onClick={() => setSelected(skill)}
                type="button"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="font-medium text-text">{skill.name}</div>
                  <div className="text-[10px] uppercase tracking-wide text-muted">{skill.sourceLabel}</div>
                </div>
                <div className="mt-1 line-clamp-2 text-[11px] text-muted">{skill.description || skill.bodyPreview || skill.relativePath}</div>
              </button>
            ))}
          </div>
        </div>

        <div className="min-h-0 overflow-auto rounded border border-border bg-black/20 p-2">
          <div className="mb-2 text-[11px] uppercase tracking-wide text-muted">Selected skill</div>
          {selected ? (
            <div className="space-y-2">
              <div>
                <div className="text-base font-medium text-text">{selected.name}</div>
                <div className="text-[11px] text-muted">{selected.sourceLabel} · {selected.relativePath}</div>
              </div>
              <div className="rounded border border-border/80 bg-black/20 p-2 text-[11px] text-muted">{selected.description}</div>
              <div className="rounded border border-border/80 bg-black/20 p-2 text-[11px] text-text">
                <div className="mb-1 uppercase tracking-wide text-muted">SKILL.md preview</div>
                <pre className="whitespace-pre-wrap break-words font-mono text-[10px] leading-4 text-text">{selected.bodyPreview || "No preview available."}</pre>
              </div>
              {selected.missingLinks.length > 0 && (
                <div className="rounded border border-warn/40 bg-warn/10 p-2 text-[11px] text-warn">
                  Missing linked files: {selected.missingLinks.join(", ")}
                </div>
              )}
            </div>
          ) : (
            <div className="text-[11px] text-muted">No skill selected.</div>
          )}
        </div>
      </div>
    </div>
  );
}
