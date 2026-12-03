import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Fastify from 'fastify';

import forgeRoutes from '../src/routes/forge';
import { getAgentOS, initializeAgentOS, shutdownAgentOS } from '../src/lib/agentos';

const code = 'function execute(input) { return { sum: input.a + input.b }; }';
const request = {
  name: 'add_numbers',
  description: 'Add two numbers.',
  inputSchema: {
    type: 'object',
    properties: { a: { type: 'number' }, b: { type: 'number' } },
    required: ['a', 'b'],
  },
  outputSchema: { type: 'object', properties: { sum: { type: 'number' } }, required: ['sum'] },
  implementation: { mode: 'sandbox', code, allowlist: [] },
  testCases: [{ input: { a: 2, b: 3 }, expectedOutput: { sum: 5 } }],
};

test('direct forge returns the real engine trace and runs the registered tool', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'workbench-forge-runtime-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.AGENTOS_WORKBENCH_DB_PATH = path.join(dir, 'agentos.db');
  process.env.AGENTOS_WORKBENCH_ENABLE_RUNTIME_RAG = 'false';
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GROQ_API_KEY;
  process.env.OPENAI_API_KEY = 'dummy-key';

  const app = Fastify();
  await app.register(forgeRoutes, { prefix: '/api/agency' });
  try {
    const forge = (payload: object) =>
      app.inject({ method: 'POST', url: '/api/agency/forge', payload });

    const missingKey = await forge(request);
    assert.equal(missingKey.statusCode, 503, 'a usable backend key is required');
    assert.match(missingKey.body, /backend\/\.env/);

    process.env.OPENAI_API_KEY = 'test-key';
    await initializeAgentOS();
    const runtime = await getAgentOS();
    const manager = runtime.getModelProviderManager?.() as {
      getDefaultProvider(): { generateCompletion(): Promise<unknown> };
    };
    const provider = manager.getDefaultProvider();
    let approve = true;
    const judge = t.mock.method(provider, 'generateCompletion', async () => ({
      choices: [{
        message: {
          content: JSON.stringify({
            safety: { passed: true, concerns: [] },
            correctness: { passed: approve, failedTests: approve ? [] : [1] },
            determinism: { likely: true, reasoning: 'The inputs determine the result.' },
            bounded: { likely: true, reasoning: 'One addition.' },
            confidence: approve ? 0.99 : 0.2,
            approved: approve,
            reasoning: approve ? 'The addition returned the expected sum.' : 'The sum did not match.',
          }),
        },
      }],
    }));

    assert.equal((await forge({ ...request, testCases: [] })).statusCode, 400);
    assert.equal(judge.mock.callCount(), 0, 'schema errors stop before the judge');

    const response = await forge(request);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers['x-agentos-workbench-mode'], 'runtime');
    const { mode, result } = response.json();
    assert.equal(mode, 'runtime');
    assert.equal(result.success, true);
    const { trace } = result;
    assert.equal(trace.via, 'direct');
    assert.equal(trace.stage, 'approved');
    assert.equal(trace.reason, null);
    assert.deepEqual(trace.executor, { name: 'quickjs-wasm', isolates: true });
    assert.equal(trace.provenance.request.kind, 'caller');
    assert.equal(trace.provenance.request.aiGenerated, null);
    assert.equal(trace.request.implementation.code, code);
    assert.equal(trace.tests[0].ran, true);
    assert.equal(trace.tests[0].result.success, true);
    assert.deepEqual(trace.tests[0].result.output, { sum: 5 });
    assert.equal(trace.verdict.reasoning, 'The addition returned the expected sum.');
    assert.equal(trace.judgeDetail.boundedReasoning, 'One addition.');

    const run = await app.inject({
      method: 'POST',
      url: `/api/agency/forged-tools/${encodeURIComponent(trace.toolId)}/run`,
      payload: { a: 7, b: 8 },
    });
    assert.equal(run.statusCode, 200, run.body);
    assert.deepEqual(run.json().result, { sum: 15 });

    approve = false;
    const rejected = await forge({
      ...request,
      name: 'check_sum',
      testCases: [{ input: { a: 2, b: 3 }, expectedOutput: { sum: 6 } }],
    });
    assert.equal(rejected.statusCode, 200, rejected.body);
    const rejectedTrace = rejected.json().result.trace;
    assert.equal(rejectedTrace.stage, 'judge_rejected');
    assert.equal(rejectedTrace.reason, 'The sum did not match.');
    assert.deepEqual(rejectedTrace.judgeDetail.failedTests, [1]);

    const refused = await forge({
      ...request,
      name: 'invalid_code',
      implementation: { ...request.implementation, code: 'function execute() { return eval("1"); }' },
    });
    assert.equal(refused.statusCode, 200, refused.body);
    const refusedTrace = refused.json().result.trace;
    assert.equal(refusedTrace.stage, 'code_validation');
    assert.equal(refusedTrace.tests[0].ran, false);
    assert.ok(refusedTrace.reason);
    assert.equal(judge.mock.callCount(), 2);

    const history = await app.inject('/api/agency/forge-traces');
    assert.equal(history.statusCode, 200, history.body);
    assert.deepEqual(history.json().traces.map((entry: { forgeId: string }) => entry.forgeId), [
      refusedTrace.forgeId, rejectedTrace.forgeId, trace.forgeId,
    ]);
    const detail = await app.inject(`/api/agency/forge-traces/${encodeURIComponent(trace.forgeId)}`);
    assert.equal(detail.statusCode, 200, detail.body);
    assert.deepEqual(detail.json().trace, trace);
  } finally {
    await app.close();
    await shutdownAgentOS();
  }
});
