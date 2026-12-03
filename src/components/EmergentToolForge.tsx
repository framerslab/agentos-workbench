import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { ForgeTrace, PromotionResult, ToolForgeResult } from '@framers/agentos';

import { ForgeTraceView } from '@/components/ForgeTraceView';
import { resolveWorkbenchApiBaseUrl } from '@/lib/agentosClient';
import { useForgeStore, type ForgeRegistryEntry } from '@/state/forgeStore';

import './EmergentToolForge.css';

const EXAMPLE = {
  name: 'add_numbers',
  description: 'Add two numbers.',
  inputSchema: {
    type: 'object',
    properties: { a: { type: 'number' }, b: { type: 'number' } },
    required: ['a', 'b'],
  },
  outputSchema: { type: 'object', properties: { sum: { type: 'number' } }, required: ['sum'] },
  implementation: {
    mode: 'sandbox',
    code: 'function execute(input) { return { sum: input.a + input.b }; }',
    allowlist: [],
  },
  testCases: [{ input: { a: 2, b: 3 }, expectedOutput: { sum: 5 } }],
};

type View = 'Forge' | 'Trace' | 'Registry';
type Mode = 'Direct' | 'Agent turn';

async function forgeApi<T>(path: string, options?: RequestInit): Promise<T & { mode: 'runtime'; error?: string }> {
  const base = resolveWorkbenchApiBaseUrl().replace(/\/$/, '');
  const response = await fetch(`${base}/api/agency/${path}`, options);
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.mode !== 'runtime') {
    const fields = Array.isArray(payload?.validation)
      ? payload.validation.map(({ path, message }: { path: string; message: string }) => `${path} ${message}`.trim())
      : [];
    throw new Error([payload?.error || 'The forge runtime is unavailable.', ...fields].join(' '));
  }
  return payload;
}

function jsonPost(value: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  };
}

function errorText(error: unknown) {
  return error instanceof SyntaxError
    ? 'Enter valid JSON.'
    : error instanceof Error && !(error instanceof TypeError) ? error.message : 'The forge runtime is unavailable.';
}

export function EmergentToolForge() {
  const { traces, tools, applyTraces, recordTraces, applyTools } = useForgeStore();
  const [view, setView] = useState<View>('Forge');
  const [mode, setMode] = useState<Mode>('Direct');
  const [request, setRequest] = useState(() => JSON.stringify(EXAMPLE, null, 2));
  const [description, setDescription] = useState('');
  const [traceId, setTraceId] = useState('');
  const [toolId, setToolId] = useState('');
  const [toolInput, setToolInput] = useState('{}');
  const [busy, setBusy] = useState(false);
  const [runtimeReady, setRuntimeReady] = useState(false);
  const [checkingRuntime, setCheckingRuntime] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [output, setOutput] = useState('');

  async function refreshTools() {
    const reply = await forgeApi<{ tools: ForgeRegistryEntry[] }>('forged-tools');
    applyTools(reply.tools);
    setRuntimeReady(true);
  }

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    void Promise.all([
      forgeApi<{ traces: ForgeTrace[] }>('forge-traces', options),
      forgeApi<{ tools: ForgeRegistryEntry[] }>('forged-tools', options),
    ]).then(([traceReply, toolsReply]) => {
      if (controller.signal.aborted) return;
      applyTraces(traceReply.traces);
      applyTools(toolsReply.tools);
      setRuntimeReady(true);
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(errorText(failure));
    }).finally(() => {
      if (!controller.signal.aborted) setCheckingRuntime(false);
    });
    return () => controller.abort();
  }, [applyTools, applyTraces]);

  async function act(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  function showTraces(next: ForgeTrace[]) {
    if (next.length) {
      recordTraces(next);
      setTraceId(next[0].forgeId);
      setView('Trace');
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void act(async () => {
      if (mode === 'Direct') {
        const { result } = await forgeApi<{ result: ToolForgeResult }>('forge', jsonPost(JSON.parse(request)));
        if (result.trace) showTraces([result.trace]);
        else setError(result.error ?? 'The runtime returned no forge trace.');
      } else {
        const reply = await forgeApi<{ traces: ForgeTrace[] }>('forge-turn', jsonPost({ description }));
        showTraces(reply.traces);
        if (reply.error) setError(reply.error);
        else if (!reply.traces.length) setNotice('The agent turn did not attempt a forge.');
      }
      await refreshTools();
    });
  }

  function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setOutput('');
    void act(async () => {
      const reply = await forgeApi<{ result: unknown }>(
        `forged-tools/${encodeURIComponent(toolId)}/run`, jsonPost(JSON.parse(toolInput)),
      );
      setOutput(JSON.stringify(reply.result, null, 2) ?? 'No output');
      await refreshTools();
    });
  }

  function promote() {
    void act(async () => {
      const { promotion, thresholds } = await forgeApi<{
        promotion: PromotionResult | null;
        thresholds: { uses: number; confidence: number };
      }>(`forged-tools/${encodeURIComponent(toolId)}/promote`, { method: 'POST' });
      if (promotion) {
        setNotice([
          promotion.success ? 'Tool promoted to the Agent tier.' : promotion.error ?? 'The tool stays in its current tier.',
          promotion.verdict?.safetyAuditor.reasoning,
          promotion.verdict?.correctnessReviewer.reasoning,
        ].filter(Boolean).join(' '));
      } else {
        setNotice(`Promotion requires an active session tool, ${thresholds.uses} uses and ${Math.round(thresholds.confidence * 100)}% confidence.`);
      }
      await refreshTools();
    });
  }

  const selectedTrace = traces.find((trace) => trace.forgeId === traceId) ?? traces[0];
  const selectedTool = tools.find(({ tool }) => tool.id === toolId);

  return (
    <section aria-label="Tool Forge" className="forge-panel">
      <div className="forge-heading">
        <h2>Tool Forge</h2>
        <span className="forge-runtime" role="status">
          {checkingRuntime ? 'Checking runtime' : runtimeReady ? 'Runtime' : 'Unavailable'}
        </span>
      </div>
      <nav aria-label="Forge views" className="forge-view-buttons">
        {(['Forge', 'Trace', 'Registry'] as const).map((tab) => (
          <button type="button" key={tab} aria-pressed={view === tab} onClick={() => setView(tab)}>{tab}</button>
        ))}
      </nav>
      {error && <p role="alert" className="forge-error">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {view === 'Forge' && (
        <form className="forge-form" onSubmit={submit}>
          <div className="forge-view-buttons" role="group" aria-label="Forge input mode">
            {(['Direct', 'Agent turn'] as const).map((option) => (
              <button type="button" key={option} aria-pressed={mode === option} disabled={busy}
                onClick={() => setMode(option)}>{option}</button>
            ))}
          </div>
          {mode === 'Direct' ? (
            <label>
              Forge request (JSON)
              <textarea className="forge-json" value={request} onChange={(event) => setRequest(event.target.value)}
                rows={14} spellCheck={false} required />
            </label>
          ) : (
            <>
              <p>An agent turn calls a model and may make a separate judge call for each proposed tool.</p>
              <label>
                Tool description
                <textarea value={description} onChange={(event) => setDescription(event.target.value)} rows={6} required />
              </label>
            </>
          )}
          <button className="forge-primary" type="submit" disabled={busy || checkingRuntime}>
            {busy ? 'Running…' : mode === 'Direct' ? 'Forge directly' : 'Run agent turn'}
          </button>
        </form>
      )}
      {view === 'Trace' && (
        selectedTrace ? (
          <div className="forge-form">
            {traces.length > 1 && (
              <label>
                Forge attempt
                <select value={selectedTrace.forgeId} onChange={(event) => setTraceId(event.target.value)}>
                  {traces.map((trace) => (
                    <option key={trace.forgeId} value={trace.forgeId}>{typeof trace.toolName === 'string' ? trace.toolName : 'Forge attempt'} · {trace.outcome} · {new Date(trace.finishedAt).toLocaleTimeString()}</option>
                  ))}
                </select>
              </label>
            )}
            <ForgeTraceView key={selectedTrace.forgeId} trace={selectedTrace} />
          </div>
        ) : <p>Run a forge to see its trace.</p>
      )}
      {view === 'Registry' && (
        <div className="forge-form">
          <button className="forge-refresh" type="button" disabled={busy} onClick={() => void act(refreshTools)}>Refresh tools</button>
          {tools.length === 0 ? <p>There are no registered forged tools.</p> : (
            <label>
              Forged tool
              <select value={toolId} onChange={(event) => { setToolId(event.target.value); setOutput(''); setNotice(''); }}>
                <option value="">Choose a tool</option>
                {tools.map(({ tool, state }) => <option key={tool.id} value={tool.id}>{tool.name} · {tool.tier} · {state}</option>)}
              </select>
            </label>
          )}
          {selectedTool && (
            <>
              <p>{selectedTool.tool.description}</p>
              {selectedTool.tool.usageStats && <p>Uses {selectedTool.tool.usageStats.totalUses} · Confidence {Math.round(selectedTool.tool.usageStats.confidenceScore * 100)}%</p>}
              {selectedTool.reason && <p>{selectedTool.reason === 'source_not_persisted' ? 'Sandbox source is not kept across restarts.' : selectedTool.reason.replace(/_/g, ' ')}</p>}
              {selectedTool.state === 'active' && (
                <form className="forge-form" onSubmit={run}>
                  <label>Tool input (JSON)
                    <textarea className="forge-json" value={toolInput} onChange={(event) => setToolInput(event.target.value)} rows={4} required />
                  </label>
                  <div className="forge-view-buttons">
                    <button type="submit" className="forge-primary" disabled={busy}>Run tool</button>
                    {selectedTool.tool.tier === 'session' && <button type="button" onClick={promote} disabled={busy}>Promote</button>}
                  </div>
                </form>
              )}
              {output && <div className="forge-value"><h3>Tool output</h3><pre>{output}</pre></div>}
            </>
          )}
        </div>
      )}
    </section>
  );
}
