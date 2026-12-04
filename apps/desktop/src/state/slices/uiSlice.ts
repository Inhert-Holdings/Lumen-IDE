import type { AppSliceCreator, UiSlice } from "@/state/storeTypes";

export const createUiSlice: AppSliceCreator<UiSlice> = (set) => ({
  explorerVisible: true,
  terminalVisible: true,
  commandPaletteOpen: false,
  focusMode: true,
  showAdvancedPanels: false,
  performanceMetrics: {
    app_bootstrap_ms: [],
    workspace_open_ms: [],
    panel_switch_ms: []
  },
  rightPanelTab: "agent",
  bottomPanelTab: "terminal",
  toggleExplorer: () => set((state) => ({ explorerVisible: !state.explorerVisible })),
  toggleTerminal: () => set((state) => ({ terminalVisible: !state.terminalVisible })),
  toggleCommandPalette: (open) =>
    set((state) => ({ commandPaletteOpen: typeof open === "boolean" ? open : !state.commandPaletteOpen })),
  setFocusMode: (focusMode) => set({ focusMode }),
  toggleFocusMode: () => set((state) => ({ focusMode: !state.focusMode })),
  setShowAdvancedPanels: (showAdvancedPanels) => set({ showAdvancedPanels }),
  toggleShowAdvancedPanels: () => set((state) => ({ showAdvancedPanels: !state.showAdvancedPanels })),
  recordPerformanceMetric: (metric, valueMs) =>
    set((state) => {
      const safeValue = Number.isFinite(valueMs) ? Math.max(0, Math.round(valueMs * 100) / 100) : 0;
      const current = state.performanceMetrics[metric] || [];
      return {
        performanceMetrics: {
          ...state.performanceMetrics,
          [metric]: [...current.slice(-39), safeValue]
        }
      };
    }),
  clearPerformanceMetrics: () =>
    set({
      performanceMetrics: {
        app_bootstrap_ms: [],
        workspace_open_ms: [],
        panel_switch_ms: []
      }
    }),
  setRightPanelTab: (rightPanelTab) => set({ rightPanelTab }),
  setBottomPanelTab: (bottomPanelTab) => set({ bottomPanelTab })
});
