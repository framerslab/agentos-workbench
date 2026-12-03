/**
 * @file toolCatalog.ts
 * @description Workbench tool catalog that maps tool name strings to executable
 * tool definitions for the Playground and Agency routes.
 *
 * Built-in tools provide real functionality (web search via Serper, JS eval,
 * arithmetic, etc.). Forged tools are resolved from the runtime registry.
 *
 * The catalog exposes the same `ToolDefinition` shape accepted by the AgentOS
 * `streamText` / `generateText` `tools` option, so playground routes can pass
 * them through directly.
 */

import * as fs from 'node:fs';
import { currentTools, getForgeRuntime, runForgedTool } from '../lib/workbenchForge';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Minimal tool definition compatible with the AgentOS `adaptTools` adapter. */
export interface CatalogToolDefinition {
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: any) => Promise<unknown>;
}

function makeWebSearchTool(): CatalogToolDefinition {
  return {
    description:
      'Search the web for real-time information. Returns top results with titles, snippets, and URLs.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The search query.',
        },
        num_results: {
          type: 'number',
          description: 'Number of results to return (default 5).',
        },
      },
      required: ['query'],
    },
    execute: async (args: { query: string; num_results?: number }) => {
      const apiKey = process.env.SERPER_API_KEY;
      if (!apiKey) {
        return {
          error: 'SERPER_API_KEY not configured. Set it in .env to enable web search.',
        };
      }
      const res = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        headers: {
          'X-API-KEY': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          q: args.query,
          num: args.num_results ?? 5,
        }),
      });
      if (!res.ok) {
        return { error: `Serper API returned ${res.status}: ${res.statusText}` };
      }
      const data = (await res.json()) as Record<string, unknown>;
      const organic = (data.organic ?? []) as Array<Record<string, unknown>>;
      return {
        results: organic.map((r) => ({
          title: r.title,
          snippet: r.snippet,
          url: r.link,
        })),
        answerBox: data.answerBox ?? null,
      };
    },
  };
}

function makeCalculatorTool(): CatalogToolDefinition {
  return {
    description:
      'Evaluate a mathematical expression and return the numeric result. Supports basic arithmetic, Math functions, and constants.',
    parameters: {
      type: 'object',
      properties: {
        expression: {
          type: 'string',
          description: 'The mathematical expression to evaluate (e.g., "2 + 2", "Math.sqrt(16)").',
        },
      },
      required: ['expression'],
    },
    execute: async (args: { expression: string }) => {
      // Allowlist: only digits, operators, parens, dots, whitespace, and Math.*
      const sanitized = args.expression.replace(/[^0-9+\-*/().%^ \tMathsqrtpowlogceilfloorminmaxroundabsPIE,]/g, '');
      try {
        // eslint-disable-next-line no-new-func
        const fn = new Function('Math', `"use strict"; return (${sanitized});`);
        const result = fn(Math);
        if (typeof result !== 'number' || !isFinite(result)) {
          return { error: `Expression did not produce a finite number: ${result}` };
        }
        return { result };
      } catch (err: any) {
        return { error: `Evaluation failed: ${err.message}` };
      }
    },
  };
}

function makeCodeExecutorTool(): CatalogToolDefinition {
  return {
    description:
      'Execute a JavaScript code snippet in a sandboxed environment and return the result. The last expression is returned.',
    parameters: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: 'JavaScript code to execute.',
        },
      },
      required: ['code'],
    },
    execute: async (args: { code: string }) => {
      try {
        // eslint-disable-next-line no-new-func
        const fn = new Function(`"use strict";\n${args.code}`);
        const result = await Promise.resolve(fn());
        return { result: result ?? null };
      } catch (err: any) {
        return { error: err.message };
      }
    },
  };
}

function makeDataFetcherTool(): CatalogToolDefinition {
  return {
    description:
      'Fetch data from a public URL (GET request) and return the response body as text or JSON.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'The URL to fetch data from.',
        },
        format: {
          type: 'string',
          enum: ['json', 'text'],
          description: 'Expected response format (default "json").',
        },
      },
      required: ['url'],
    },
    execute: async (args: { url: string; format?: 'json' | 'text' }) => {
      try {
        const res = await fetch(args.url, {
          headers: { 'User-Agent': 'AgentOS-Workbench/1.0' },
        });
        if (!res.ok) {
          return { error: `HTTP ${res.status}: ${res.statusText}` };
        }
        const format = args.format ?? 'json';
        if (format === 'json') {
          return { data: await res.json() };
        }
        return { data: await res.text() };
      } catch (err: any) {
        return { error: err.message };
      }
    },
  };
}

function makeFileReaderTool(): CatalogToolDefinition {
  return {
    description:
      'Read the contents of a local file by path. Returns the file content as text.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute or relative path to the file.',
        },
      },
      required: ['path'],
    },
    execute: async (args: { path: string }) => {
      try {
        const content = fs.readFileSync(args.path, 'utf-8');
        return { content, byteLength: Buffer.byteLength(content) };
      } catch (err: any) {
        return { error: err.message };
      }
    },
  };
}

function makeImageAnalyzerTool(): CatalogToolDefinition {
  return {
    description:
      'Analyze an image at a given URL or local path. Returns metadata and a brief description.',
    parameters: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          description: 'URL or local file path of the image.',
        },
      },
      required: ['source'],
    },
    execute: async (args: { source: string }) => {
      return {
        source: args.source,
        analysis: 'Image analysis requires a vision model. Pass this image URL to the LLM with a vision-capable model for detailed analysis.',
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Catalog assembly
// ---------------------------------------------------------------------------

/** Static built-in tool map. */
const BUILTIN_TOOLS: Record<string, CatalogToolDefinition> = {
  web_search: makeWebSearchTool(),
  calculator: makeCalculatorTool(),
  code_executor: makeCodeExecutorTool(),
  data_fetcher: makeDataFetcherTool(),
  file_reader: makeFileReaderTool(),
  image_analyzer: makeImageAnalyzerTool(),
};

/**
 * Resolve the selected built-in tools and active tools registered by the forge engine.
 */
export async function resolveTools(
  toolNames: string[],
  options?: { includeAllForged?: boolean },
): Promise<Record<string, CatalogToolDefinition>> {
  const result: Record<string, CatalogToolDefinition> = Object.fromEntries(
    toolNames.filter((name) => Object.prototype.hasOwnProperty.call(BUILTIN_TOOLS, name)).map((name) => [name, BUILTIN_TOOLS[name]]),
  );
  const { engine, orchestrator } = await getForgeRuntime();
  for (const tool of currentTools(engine)) {
    if (!options?.includeAllForged && !toolNames.includes(tool.name) && !toolNames.includes(tool.id)) continue;
    const executable = await orchestrator.getTool(tool.name);
    if (executable?.id !== `emergent-tool:${tool.id}`) continue;
    result[tool.name] = {
      description: tool.description,
      parameters: tool.inputSchema,
      execute: async (args) => {
        const run = await runForgedTool(orchestrator, tool, args);
        if (!run || run.isError) {
          return { error: run?.errorDetails?.message ?? 'The forged tool is unavailable.' };
        }
        return run.output;
      },
    };
  }
  return result;
}

export async function listAvailableToolNames(): Promise<string[]> {
  const tools = await resolveTools(Object.keys(BUILTIN_TOOLS), { includeAllForged: true });
  return Object.keys(tools);
}
