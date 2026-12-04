import { randomUUID } from 'node:crypto';
import type { EmergentCapabilityEngine, EmergentTool, LoadedToolOutcome, ToolTier } from '@framers/agentos';
import { getAgentOS, initializeAgentOS } from './agentos';
import { listForgeTraces } from './forgeTraces';

export const DIRECT_SESSION = 'workbench-forge';
export const DIRECT_AGENT = 'workbench-developer';
export const TURN_PERSONA = 'default';
export const WORKBENCH_USER = 'agentos-workbench-user';
type RestoredTool = LoadedToolOutcome & { tier: ToolTier };

const loaded = new WeakMap<EmergentCapabilityEngine, Promise<Map<string, RestoredTool>>>();

function restoreRegistry(engine: EmergentCapabilityEngine) {
  let loading = loaded.get(engine);
  if (!loading) {
    loading = (async () => {
      const session = await engine.loadPersistedTools({ tiers: ['session'], sessionId: DIRECT_SESSION });
      const developer = await engine.loadPersistedTools({ tiers: ['agent'], agentId: DIRECT_AGENT });
      const persona = await engine.loadPersistedTools({ tiers: ['agent'], agentId: TURN_PERSONA });
      const outcomes: RestoredTool[] = [
        ...session.outcomes.map((outcome) => ({ ...outcome, tier: 'session' as const })),
        ...[...developer.outcomes, ...persona.outcomes].map((outcome) => ({ ...outcome, tier: 'agent' as const })),
      ];
      return new Map(outcomes.map((outcome) => [outcome.toolId, outcome]));
    })().catch((error: unknown) => {
      loaded.delete(engine);
      throw error;
    });
    loaded.set(engine, loading);
  }
  return loading;
}

export async function getForgeRuntime() {
  await initializeAgentOS();
  const agentos = await getAgentOS();
  const orchestrator = agentos.getToolOrchestrator?.();
  const engine = orchestrator?.getEmergentEngine();
  if (!orchestrator || !engine) {
    throw new Error('The forge engine did not initialize.');
  }
  const restored = await restoreRegistry(engine);
  return { agentos, engine, orchestrator, restored };
}

export function currentTools(engine: EmergentCapabilityEngine) {
  const sessions = new Set([DIRECT_SESSION]);
  for (const trace of listForgeTraces()) {
    if (trace.via === 'forge_tool' && trace.correlationId) sessions.add(trace.correlationId);
  }
  const tools = [
    ...Array.from(sessions).flatMap((id) => engine.getSessionTools(id)),
    ...engine.getAgentTools(DIRECT_AGENT),
    ...engine.getAgentTools(TURN_PERSONA),
  ];
  return Array.from(new Map(tools.map((tool) => [tool.id, tool])).values());
}

export async function runForgedTool(
  orchestrator: Awaited<ReturnType<typeof getForgeRuntime>>['orchestrator'],
  tool: EmergentTool,
  args: Record<string, unknown>,
) {
  const executable = await orchestrator.getTool(tool.name);
  if (executable?.id !== `emergent-tool:${tool.id}`) return undefined;
  const source = listForgeTraces().find((trace) => trace.toolId === tool.id && trace.outcome === 'approved');
  return orchestrator.processToolCall({
    toolCallRequest: { id: randomUUID(), name: tool.name, arguments: args },
    tool: executable,
    gmiId: DIRECT_AGENT,
    personaId: tool.createdBy,
    personaCapabilities: [],
    userContext: { userId: WORKBENCH_USER },
    correlationId: source?.correlationId ?? DIRECT_SESSION,
    sessionData: { sessionId: source?.sessionId ?? DIRECT_SESSION },
  });
}
