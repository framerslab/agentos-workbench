import { randomUUID } from 'node:crypto';
import type { ForgeToolRequest } from '@framers/agentos';
import Ajv from 'ajv';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { hasWorkbenchModelKey, resolveWorkbenchDefaultLlm } from '../lib/agentos';
import { getForgeTrace, listForgeTraces } from '../lib/forgeTraces';
import {
  DIRECT_AGENT, DIRECT_SESSION, TURN_PERSONA, WORKBENCH_USER,
  currentTools, getForgeRuntime, runForgedTool,
} from '../lib/workbenchForge';

const thresholds = { uses: 5, confidence: 0.8 };

export const WORKBENCH_FORGE_MODE_HEADER = 'X-AgentOS-Workbench-Mode';

const ajv = new Ajv({ strict: false, allErrors: true });

function missingModelKey(reply: FastifyReply) {
  return reply.code(503).send({
    mode: 'runtime',
    error: 'Add a model provider key to backend/.env and restart the backend.',
  });
}

export default async function forgeRoutes(server: FastifyInstance) {
  server.addHook('onRequest', async (_request, reply) => {
    reply.header(WORKBENCH_FORGE_MODE_HEADER, 'runtime');
  });

  server.setErrorHandler((error, _request, reply) => {
    const statusCode = error && typeof error === 'object' && 'statusCode' in error ? error.statusCode : undefined;
    if (statusCode === 400 || statusCode === 413 || statusCode === 415) {
      return reply.code(statusCode).send({ mode: 'runtime', error: 'Send a valid JSON request body.' });
    }
    return reply.code(500).send({ mode: 'runtime', error: 'The forge runtime could not complete the request.' });
  });

  server.post('/forge', async (request, reply) => {
    if (!hasWorkbenchModelKey()) return missingModelKey(reply);

    const { engine, orchestrator } = await getForgeRuntime();
    const metaTool = await orchestrator.getTool('forge_tool');
    if (!metaTool) {
      return reply.code(503).send({ mode: 'runtime', error: 'The runtime forge tool is unavailable.' });
    }

    const validate = ajv.compile<ForgeToolRequest>(metaTool.inputSchema);
    if (!validate(request.body)) {
      return reply.code(400).send({
        mode: 'runtime',
        error: 'The forge request is invalid.',
        validation: validate.errors?.map(({ instancePath, message }) => ({ path: instancePath, message })),
      });
    }

    const forgeId = randomUUID();
    try {
      const result = await engine.forge(request.body, { agentId: DIRECT_AGENT, sessionId: DIRECT_SESSION, forgeId });
      return { mode: 'runtime', result };
    } catch {
      const trace = getForgeTrace(forgeId);
      if (!trace) throw new Error('The runtime returned no forge record.');
      return { mode: 'runtime', result: { success: false, trace } };
    }
  });

  server.post<{ Body: { description?: string } }>('/forge-turn', async (request, reply) => {
    if (!hasWorkbenchModelKey()) return missingModelKey(reply);

    const description = request.body?.description;
    if (typeof description !== 'string' || !description.trim()) {
      return reply.code(400).send({ mode: 'runtime', error: 'Enter what you want the agent to forge.' });
    }

    const { agentos } = await getForgeRuntime();
    const sessionId = `workbench-forge-${randomUUID()}`;
    const { providerId, modelId } = resolveWorkbenchDefaultLlm();
    let failed = false;
    const turn = agentos.processRequest({
      userId: WORKBENCH_USER,
      sessionId,
      conversationId: sessionId,
      selectedPersonaId: TURN_PERSONA,
      textInput: `Use forge_tool to propose and test the tool requested below.\n\n${description}`,
      options: { preferredProviderId: providerId, preferredModelId: modelId },
    });
    try {
      for await (const chunk of turn) {
        if (chunk.type === 'error') failed = true;
      }
    } catch {
      failed = true;
    }

    // Each invocation owns a fresh session. Tool calls carry this session id,
    // even when the runtime stream has no tool result or correlation id.
    const traces = listForgeTraces().filter((trace) =>
      trace.via === 'forge_tool' && trace.sessionId === sessionId);
    return {
      mode: 'runtime',
      matchedBy: 'session',
      traces,
      ...(failed ? { error: 'The agent turn did not complete.' } : {}),
    };
  });

  server.get('/forge-traces', async () => ({ mode: 'runtime', traces: listForgeTraces() }));

  server.get<{ Params: { forgeId: string } }>('/forge-traces/:forgeId', async (request, reply) => {
    const trace = getForgeTrace(request.params.forgeId);
    return trace ? { mode: 'runtime', trace }
      : reply.code(404).send({ mode: 'runtime', error: 'The forge trace is unavailable.' });
  });

  server.get('/forged-tools', async () => {
    const { engine, orchestrator, restored } = await getForgeRuntime();
    const knownTools = currentTools(engine);
    const live = await Promise.all(knownTools.map(async (tool) => {
      const executable = await orchestrator.getTool(tool.name);
      if (executable?.id === `emergent-tool:${tool.id}`) {
        return { tool, state: 'active', reason: null };
      }
      const outcome = restored.get(tool.id);
      return { tool, state: outcome?.state ?? 'suspended', reason: outcome?.reason ?? 'executable_unavailable' };
    }));
    const unavailable = Array.from(restored.values())
      .filter(({ toolId, state }) => state !== 'active' && !knownTools.some((tool) => tool.id === toolId))
      .map(({ toolId, name, tier, state, reason }) => ({ tool: { id: toolId, name, tier }, state, reason }));
    return { mode: 'runtime', tools: [...live, ...unavailable] };
  });

  server.post<{ Params: { id: string }; Body: Record<string, unknown> }>(
    '/forged-tools/:id/run', async (request, reply) => {
      if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
        return reply.code(400).send({ mode: 'runtime', error: 'Enter a JSON object for the tool input.' });
      }
      const { engine, orchestrator } = await getForgeRuntime();
      const tool = currentTools(engine).find(({ id }) => id === request.params.id);
      if (!tool) return reply.code(404).send({ mode: 'runtime', error: 'The forged tool is unavailable.' });
      const result = await runForgedTool(orchestrator, tool, request.body);
      if (!result) return reply.code(409).send({ mode: 'runtime', error: 'The tool has no active executable.' });
      if (result.isError) {
        return reply.code(422).send({
          mode: 'runtime', ok: false, error: result.errorDetails?.message ?? 'The tool could not run.',
        });
      }
      return { mode: 'runtime', ok: true, result: result.output };
    },
  );

  server.post<{ Params: { id: string } }>('/forged-tools/:id/promote', async (request, reply) => {
    if (!hasWorkbenchModelKey()) return missingModelKey(reply);
    const { engine } = await getForgeRuntime();
    if (!currentTools(engine).some(({ id }) => id === request.params.id)) {
      return reply.code(404).send({ mode: 'runtime', error: 'The forged tool is unavailable.' });
    }
    const promotion = await engine.checkPromotion(request.params.id);
    return { mode: 'runtime', promotion, thresholds };
  });
}
