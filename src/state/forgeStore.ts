import type { EmergentTool, ForgeTrace, ToolState } from '@framers/agentos';
import { create } from 'zustand';

export interface ForgeRegistryEntry {
  tool: Pick<EmergentTool, 'id' | 'name' | 'tier'> & Partial<Pick<EmergentTool, 'description' | 'usageStats'>>;
  state: ToolState;
  reason: string | null;
}

interface ForgeState {
  traces: ForgeTrace[];
  tools: ForgeRegistryEntry[];
  applyTraces: (traces: ForgeTrace[]) => void;
  recordTraces: (traces: ForgeTrace[]) => void;
  applyTools: (tools: ForgeRegistryEntry[]) => void;
}

export const useForgeStore = create<ForgeState>((set) => ({
  traces: [],
  tools: [],
  applyTraces: (traces) => set({ traces }),
  recordTraces: (traces) => set((current) => {
    const incoming = new Set(traces.map(({ forgeId }) => forgeId));
    return { traces: [...traces, ...current.traces.filter(({ forgeId }) => !incoming.has(forgeId))].slice(0, 500) };
  }),
  applyTools: (tools) => set({ tools }),
}));
