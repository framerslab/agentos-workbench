import { expect, test } from '@playwright/test';

import { gotoWorkbench, installDefaultApiMocks, waitForWorkbenchReady } from './helpers/workbench';

const input = {
  name: 'add_numbers',
  description: 'Add two numbers.',
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  implementation: {
    mode: 'sandbox',
    code: 'function execute(input) { return { sum: input.a + input.b }; }',
    allowlist: [],
  },
  testCases: [{ input: { a: 2, b: 3 }, expectedOutput: { sum: 5 } }],
};
const at = '2026-11-20T12:00:00.000Z';
const trace = {
  traceVersion: 1,
  forgeId: 'forge-add-numbers',
  recordedBy: 'engine',
  via: 'direct',
  agentId: 'workbench-developer',
  sessionId: 'workbench',
  correlationId: null,
  toolName: input.name,
  mode: 'sandbox',
  outcome: 'rejected',
  stage: 'judge_rejected',
  reason: 'The judge requested an overflow test.',
  startedAt: at,
  finishedAt: at,
  durationMs: 25,
  request: {
    name: input.name,
    description: input.description,
    inputSchema: input.inputSchema,
    outputSchema: input.outputSchema,
    implementation: input.implementation,
  },
  justification: null,
  tests: [{
    index: 0,
    ...input.testCases[0],
    ran: true,
    result: { success: true, output: { sum: 5 } },
  }],
  executor: { name: 'quickjs-wasm', isolates: true },
  verdict: {
    approved: false, correctness: 1, safety: 1, determinism: 1, bounded: 1,
    confidence: 0.2, reasoning: 'The judge requested an overflow test.',
  },
  judgeDetail: {
    judgeModel: 'test-model', replyParsed: true, judgeError: null, judgeApproved: false,
    safetyPassed: true, safetyConcerns: [], correctnessPassed: true, failedTests: [],
    deterministic: true, determinismReasoning: 'The inputs determine the sum.',
    bounded: true, boundedReasoning: 'One addition.',
  },
  toolId: null,
  provenance: {
    provenanceVersion: 1,
    request: { kind: 'caller', role: 'direct_caller', aiGenerated: null, provider: null, model: null, modelSource: null, at },
    justification: null,
    verdict: { kind: 'model', role: 'judge', aiGenerated: true, provider: 'test', model: 'test-model', modelSource: 'requested', at },
    testResults: { kind: 'execution', role: 'executor', aiGenerated: false, provider: null, model: null, modelSource: null, at },
  },
  sizes: { traceBytes: 2200, codeBytes: 66, cut: [], testsOmitted: 0 },
};

for (const [size, width] of [['phone', 320], ['desktop', 1440]] as const) {
  for (const theme of ['light', 'dark'] as const) {
    test(`direct forge trace at ${size} width in ${theme}`, async ({ page, baseURL }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme });
      await installDefaultApiMocks(page);
      let forged = false;
      await page.route('**/api/agency/forged-tools', (route) =>
        route.fulfill({ json: { mode: 'runtime', tools: [] } }));
      await page.route('**/api/agency/forge-traces', (route) =>
        route.fulfill({ json: { mode: 'runtime', traces: forged ? [trace] : [] } }));
      await page.route('**/api/agency/forge', async (route) => {
        expect(route.request().postDataJSON()).toEqual(input);
        forged = true;
        await route.fulfill({ json: { mode: 'runtime', result: { success: false, trace } } });
      });

      await gotoWorkbench(page, baseURL!);
      await waitForWorkbenchReady(page);
      await page.getByRole('tab', { name: 'Tool Forge', exact: true }).click();
      await page.getByLabel('Forge request (JSON)').fill(JSON.stringify(input, null, 2));
      await page.getByRole('button', { name: 'Forge directly', exact: true }).click();

      const stations = page.getByRole('navigation', { name: 'Forge stations' });
      await expect(stations.getByRole('button')).toHaveText([
        /^Request/, /^Code/, /^Tests/, /^Judge/, /^Added/,
      ]);
      const dimensions = await stations.getByRole('button').evaluateAll((buttons) =>
        buttons.map((button) => ({
          top: button.getBoundingClientRect().top,
          right: button.getBoundingClientRect().right,
          fontSize: Number.parseFloat(getComputedStyle(button).fontSize),
        })));
      expect(new Set(dimensions.map(({ top }) => top)).size).toBe(1);
      expect(Math.min(...dimensions.map(({ fontSize }) => fontSize))).toBeGreaterThanOrEqual(15);
      expect(Math.max(...dimensions.map(({ right }) => right))).toBeLessThanOrEqual(width);

      await stations.getByRole('button', { name: /^Code/ }).click();
      await expect(page.getByText(input.implementation.code)).toBeVisible();
      await stations.getByRole('button', { name: /^Tests/ }).click();
      await expect(page.getByText('quickjs-wasm', { exact: false }).first()).toBeVisible();
      await expect(page.getByText('Case 1', { exact: false }).first()).toBeVisible();
      await stations.getByRole('button', { name: /^Judge/ }).click();
      await expect(page.locator('[data-ai-generated]').filter({ hasText: trace.verdict.reasoning }).last()).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`forge-${size}-${theme}.png`), timeout: 10_000 });
      await stations.getByRole('button', { name: /^Added/ }).click();
      await expect(page.getByText(trace.reason, { exact: true }).last()).toBeVisible();
    });
  }
}
