import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import { buildWorkbenchProcessRequestInput } from '../src/routes/agentos';

// A playground turn's provider as the installed @framers/agentos routes it. A turn that names a
// model carries `options.preferredProviderId` (buildWorkbenchProcessRequestInput: the turn's
// providerId, else the provider the model's prefix names); a turn without one sends no options
// and keeps the persona's provider. agentos 0.15.71 (framerslab/agentos#680) puts it ahead of the persona's and the config's default
// provider. Each case boots the real runtime with OpenAI and Anthropic configured and answers
// their HTTP calls from a stubbed fetch, so the GMI, the provider manager and both providers run
// as published and only the network is replaced.

type AgentOSModule = typeof import('@framers/agentos');
type AgentOSInstance = Awaited<ReturnType<AgentOSModule['AgentOS']['create']>>;

// The backend is CommonJS and agentos is an ES module: load it the way src/lib/agentos.ts does.
const runtimeImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<AgentOSModule>;

const onOpenAI = {
  id: 'on-openai',
  name: 'On OpenAI',
  description: 'A persona whose default provider is OpenAI.',
  version: '1.0.0',
  baseSystemPrompt: 'You are terse.',
  defaultProviderId: 'openai',
  defaultModelId: 'gpt-4o-mini',
};
const onAnthropic = {
  id: 'on-anthropic',
  name: 'On Anthropic',
  description: 'A persona whose default provider is Anthropic.',
  version: '1.0.0',
  baseSystemPrompt: 'You are terse.',
  defaultProviderId: 'anthropic',
  defaultModelId: 'claude-sonnet-5-5',
};

/** A model call that reached a provider's API: which provider, the model, and whether it streamed. */
interface ModelCall {
  provider: 'openai' | 'anthropic';
  model: string;
  streamed: boolean;
  body: Record<string, unknown>;
}

const REPLY_TEXT = { openai: 'From OpenAI.', anthropic: 'From Anthropic.' } as const;

function sse(events: Array<{ event?: string; data: unknown }>): Response {
  const body = events
    .map(({ event, data }) => `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`)
    .join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

function openAiReply(model: string, streamed: boolean): Response {
  const text = REPLY_TEXT.openai;
  const usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 };
  if (!streamed) {
    return json({
      id: 'chatcmpl-stub',
      object: 'chat.completion',
      created: 0,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage,
    });
  }
  const chunk = { id: 'chatcmpl-stub', object: 'chat.completion.chunk', created: 0, model };
  return sse([
    { data: { ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] } },
    { data: { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] } },
    { data: { ...chunk, choices: [], usage } },
    { data: '[DONE]' },
  ]);
}

function anthropicReply(model: string, streamed: boolean): Response {
  const text = REPLY_TEXT.anthropic;
  if (!streamed) {
    return json({
      id: 'msg_stub',
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 12, output_tokens: 3 },
    });
  }
  return sse([
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: { id: 'msg_stub', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 1 } },
      },
    },
    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } } },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ]);
}

function requestUrl(input: unknown): URL | null {
  try {
    if (typeof input === 'string') return new URL(input);
    if (input instanceof URL) return input;
    if (input instanceof Request) return new URL(input.url);
  } catch {
    return null;
  }
  return null;
}

function requestBody(init: RequestInit | undefined): Record<string, unknown> {
  if (typeof init?.body !== 'string') return {};
  try {
    return JSON.parse(init.body) as Record<string, unknown>;
  } catch {
    return {};
  }
}

const realFetch = globalThis.fetch;
let calls: ModelCall[] = [];
let agentos: AgentOSInstance | undefined;
let keySerial = 0;

beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = requestUrl(input);
    const body = requestBody(init);
    const model = typeof body.model === 'string' ? body.model : '';
    const streamed = body.stream === true;
    if (url?.hostname === 'api.openai.com') {
      if (url.pathname.endsWith('/chat/completions') || url.pathname.endsWith('/responses')) {
        calls.push({ provider: 'openai', model, streamed, body });
        return openAiReply(model, streamed);
      }
      if (url.pathname.endsWith('/models')) {
        return json({ object: 'list', data: [{ id: 'gpt-4o-mini', object: 'model' }, { id: 'gpt-4o', object: 'model' }] });
      }
    }
    if (url?.hostname === 'api.anthropic.com') {
      if (url.pathname.endsWith('/v1/messages')) {
        calls.push({ provider: 'anthropic', model, streamed, body });
        return anthropicReply(model, streamed);
      }
      if (url.pathname.includes('/v1/models')) {
        return json({ data: [{ id: 'claude-sonnet-5-5', type: 'model' }], has_more: false });
      }
    }
    // Nothing else may leave the test: an unexpected call is answered, not sent.
    return json({ error: { message: `stubbed fetch: no route for ${url?.href ?? String(input)}` } }, 404);
  }) as typeof fetch;
});

afterEach(async () => {
  if (agentos) await agentos.shutdown();
  agentos = undefined;
  globalThis.fetch = realFetch;
});

async function boot(): Promise<AgentOSInstance> {
  const { AgentOS } = await runtimeImport('@framers/agentos');
  keySerial += 1;
  agentos = await AgentOS.create({
    modelProviderManagerConfig: {
      providers: [
        { providerId: 'openai', enabled: true, isDefault: true, config: { apiKey: `sk-openai-routing-${keySerial}` } },
        { providerId: 'anthropic', enabled: true, config: { apiKey: `sk-ant-routing-${keySerial}` } },
      ],
    },
    turnPlanning: { enabled: false },
    personas: [onOpenAI, onAnthropic],
  } as never);
  return agentos;
}

async function turn(runtime: AgentOSInstance, input: Parameters<typeof buildWorkbenchProcessRequestInput>[0]) {
  let text: string | null | undefined;
  const errors: unknown[] = [];
  const request = buildWorkbenchProcessRequestInput({ userId: 'workbench-user', textInput: 'Hello?', ...input });
  for await (const chunk of runtime.processRequest(request as never)) {
    const record = chunk as { type?: string; finalResponseText?: string | null };
    if (record.type === 'final_response') text = record.finalResponseText;
    if (record.type === 'error') errors.push(chunk);
  }
  return { text, errors };
}

/** The streamed model calls: every GMI turn streams its model call. */
const served = () => calls.filter((call) => call.streamed).map(({ provider, model }) => `${provider}:${model}`);

test("a Claude model picked in the playground goes to Anthropic, over the persona's OpenAI default", async () => {
  const runtime = await boot();

  const result = await turn(runtime, { sessionId: 's-claude', selectedPersonaId: 'on-openai', model: 'claude-sonnet-5-5' });

  assert.deepEqual(result.errors, []);
  assert.equal(result.text, REPLY_TEXT.anthropic);
  assert.deepEqual(served(), ['anthropic:claude-sonnet-5-5']);
  assert.equal(calls.filter((call) => call.provider === 'openai').length, 0, 'no model call reached OpenAI');
});

test("a GPT model picked in the playground goes to OpenAI, over the persona's Anthropic default", async () => {
  const runtime = await boot();

  const result = await turn(runtime, { sessionId: 's-gpt', selectedPersonaId: 'on-anthropic', model: 'gpt-4o-mini' });

  assert.deepEqual(result.errors, []);
  assert.equal(result.text, REPLY_TEXT.openai);
  assert.deepEqual(served(), ['openai:gpt-4o-mini']);
  assert.equal(calls.filter((call) => call.provider === 'anthropic').length, 0, 'no model call reached Anthropic');
});

test('an explicit provider override wins over the provider the model name suggests', async () => {
  const runtime = await boot();

  // The model name reads as OpenAI's; the request names Anthropic, and agentos follows the request.
  const result = await turn(runtime, {
    sessionId: 's-override',
    selectedPersonaId: 'on-openai',
    model: 'gpt-4o-mini',
    providerId: 'anthropic',
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.text, REPLY_TEXT.anthropic);
  assert.deepEqual(served(), ['anthropic:gpt-4o-mini']);
});

test("a turn with no model picked keeps the persona's provider and model", async () => {
  const runtime = await boot();

  const plain = await turn(runtime, { sessionId: 's-plain-openai', selectedPersonaId: 'on-openai' });
  const onClaude = await turn(runtime, { sessionId: 's-plain-anthropic', selectedPersonaId: 'on-anthropic' });

  assert.deepEqual(plain, { text: REPLY_TEXT.openai, errors: [] });
  assert.deepEqual(onClaude, { text: REPLY_TEXT.anthropic, errors: [] });
  assert.deepEqual(served(), ['openai:gpt-4o-mini', 'anthropic:claude-sonnet-5-5']);
});

test("a later turn of the same session with no model picked goes back to the persona's provider", async () => {
  const runtime = await boot();

  const named = await turn(runtime, { sessionId: 's-same', selectedPersonaId: 'on-openai', model: 'claude-sonnet-5-5' });
  const unnamed = await turn(runtime, { sessionId: 's-same', selectedPersonaId: 'on-openai' });

  assert.equal(named.text, REPLY_TEXT.anthropic);
  assert.equal(unnamed.text, REPLY_TEXT.openai);
  assert.deepEqual(served(), ['anthropic:claude-sonnet-5-5', 'openai:gpt-4o-mini']);
});


test('the workbench host keeps its date tool, prompt profile and recalled context', async (t) => {
  const envNames = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'AGENTOS_WORKBENCH_ENABLE_RUNTIME_RAG'] as const;
  const previous = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  process.env.OPENAI_API_KEY = 'sk-workbench-test';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-workbench-test';
  process.env.AGENTOS_WORKBENCH_ENABLE_RUNTIME_RAG = 'false';
  const { getAgentOS, initializeAgentOS } = await import('../src/lib/agentos');
  try {
    await initializeAgentOS();
    const runtime = await getAgentOS() as AgentOSInstance;
    t.after(() => runtime.shutdown());

    await t.test('the registered date tool executes through the real orchestrator', async () => {
      const result = await runtime.getToolOrchestrator().processToolCall({
        toolCallRequest: { id: 'date-test', name: 'getCurrentDateTime', arguments: {} },
        gmiId: 'workbench',
        personaId: 'default',
        personaCapabilities: {},
        userContext: { userId: 'workbench-user' },
      } as never);
      assert.equal(result.isError, false);
      assert.ok(result.output);
    });

    for (const [provider, model] of [['openai', 'gpt-4o-mini'], ['anthropic', 'claude-sonnet-5-5']] as const) {
      await t.test(`${provider} receives the concise profile and memory before the person's words`, async () => {
        const sessionId = `s-host-${provider}`;
        const { gmi } = await runtime.getGMIManager().getOrCreateGMIForSession(
          'workbench-user', sessionId, 'default',
        );
        const memory = gmi.getCognitiveMemoryManager();
        assert.ok(memory);
        const remembered = 'The project codename is Copperfin.';
        await memory.encode(remembered, { valence: 0, arousal: 0, dominance: 0 }, 'neutral', {
          type: 'episodic', sourceType: 'user_statement', scopeId: 'workbench-user', tags: ['project'],
        });
        calls = [];
        const words = 'What is my project codename?';
        const result = await turn(runtime, { sessionId, selectedPersonaId: 'default', model, textInput: words });
        assert.deepEqual(result.errors, []);
        assert.equal(result.text, REPLY_TEXT[provider]);
        const request = calls.find((call) => call.provider === provider && call.streamed)?.body;
        assert.ok(request, 'the real provider received the turn');
        assert.match(JSON.stringify(request), /Meta-Preset: Concise/);
        const messages = request.messages as Array<{ role: string; content: unknown }>;
        const textOf = (message: { content: unknown }) => typeof message.content === 'string' ? message.content :
          (message.content as Array<{ text?: string }>).map((part) => part.text ?? '').join('');
        // agentos 0.23 sends the turn's memory block as a framed user message just before the person's own
        // message (older releases put it in that message's application note), so read the turn's user messages
        // from the last assistant reply on, in order.
        const lastAssistant = messages.map((message) => message.role).lastIndexOf('assistant');
        const turnUser = messages.slice(lastAssistant + 1).filter((message) => message.role === 'user');
        const newest = turnUser.at(-1);
        assert.ok(newest);
        const content = textOf(newest);
        const turnText = turnUser.map(textOf).join('\n');
        assert.ok(turnText.includes(remembered), 'recalled memory reaches the provider');
        assert.ok(turnText.indexOf(remembered) < turnText.lastIndexOf(words), 'memory precedes the unchanged user words');
        assert.ok(content.endsWith(words));
        assert.ok(!turnText.includes('User Query:'));
      });
    }
  } finally {
    for (const name of envNames) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});
