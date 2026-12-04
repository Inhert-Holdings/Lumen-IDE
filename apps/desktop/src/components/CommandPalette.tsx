import { useEffect, useMemo, useState } from "react";

import { Input } from "@/components/ui/input";

type CommandItem = {
  id: string;
  label: string;
  run: () => void;
};

type CommandPaletteProps = {
  open: boolean;
  commands: CommandItem[];
  onClose: () => void;
};

export function CommandPalette({ open, commands, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) {
      return commands.slice(0, 140);
    }
    const tokens = needle.split(/\s+/).filter(Boolean);
    const scored = commands
      .map((command) => {
        const label = String(command?.label || "");
        const haystack = label.toLowerCase();
        let score = 0;
        if (haystack === needle) score += 200;
        if (haystack.startsWith(needle)) score += 140;
        if (haystack.includes(needle)) score += 90;
        for (const token of tokens) {
          if (haystack.startsWith(token)) score += 24;
          else if (haystack.includes(token)) score += 12;
          else score -= 10;
        }
        score += Math.max(0, 24 - label.length * 0.08);
        return { command, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 140);
    return scored.map((item) => item.command);
  }, [commands, query]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
  }, [open]);

  useEffect(() => {
    if (activeIndex < filtered.length) return;
    setActiveIndex(0);
  }, [activeIndex, filtered.length]);

  if (!open) return null;

  return (
    <div className="command-overlay">
      <div className="command-surface">
        <div className="border-b border-white/8 px-3 py-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div>
              <div className="panel-kicker">Command Palette</div>
              <div className="panel-subtitle">Jump to files, panels, workspace actions, and model controls.</div>
            </div>
            <span className="metric-badge hidden sm:inline-flex">Esc to close</span>
          </div>
          <Input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") onClose();
              if (event.key === "ArrowDown") {
                event.preventDefault();
                if (!filtered.length) return;
                setActiveIndex((current) => (current + 1) % filtered.length);
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                if (!filtered.length) return;
                setActiveIndex((current) => (current - 1 + filtered.length) % filtered.length);
              }
              if (event.key === "Enter") {
                event.preventDefault();
                const selected = filtered[activeIndex];
                if (!selected) return;
                selected.run();
                onClose();
                setQuery("");
                setActiveIndex(0);
              }
            }}
            placeholder="Type a command..."
          />
        </div>
        <div className="lumen-scroll max-h-[420px] overflow-auto p-2 text-xs">
          {filtered.map((command, index) => (
            <button
              key={command.id}
              className={`command-result ${index === activeIndex ? "active" : ""}`}
              onClick={() => {
                command.run();
                onClose();
                setQuery("");
                setActiveIndex(0);
              }}
              onMouseEnter={() => setActiveIndex(index)}
            >
              <div className="min-w-0">
                <div className="truncate text-[12px] font-medium text-text">
                  {command.label.split(":")[0]}
                </div>
                {command.label.includes(":") && (
                  <div className="command-meta truncate">{command.label.slice(command.label.indexOf(":") + 1).trim()}</div>
                )}
              </div>
              <span className="command-meta hidden sm:inline-flex">Enter</span>
            </button>
          ))}
          {filtered.length === 0 && <div className="p-3 text-muted">No commands</div>}
        </div>
      </div>
    </div>
  );
}
