import type { ForgeTrace } from '@framers/agentos';

const MAX_TRACES = 500;
const MAX_BYTES = 64 * 1024 * 1024;
const traces = new Map<string, ForgeTrace>();
let traceBytes = 0;

export function rememberForgeTrace(trace: ForgeTrace): void {
  const previous = traces.get(trace.forgeId);
  if (previous) {
    traceBytes -= previous.sizes.traceBytes;
    traces.delete(trace.forgeId);
  }
  traces.set(trace.forgeId, trace);
  traceBytes += trace.sizes.traceBytes;

  for (const [id, oldest] of traces) {
    if (traces.size <= MAX_TRACES && traceBytes <= MAX_BYTES) break;
    traces.delete(id);
    traceBytes -= oldest.sizes.traceBytes;
  }
}

export function listForgeTraces(): ForgeTrace[] {
  return Array.from(traces.values()).reverse();
}

export function getForgeTrace(id: string): ForgeTrace | undefined {
  return traces.get(id);
}
