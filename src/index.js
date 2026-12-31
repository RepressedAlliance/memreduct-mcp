#!/usr/bin/env node
// MCP server that lets AI agents free RAM with the user's own Mem Reduct.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { availableMB, COOLDOWN_SECONDS, performClean } from './clean.js';
import { setupStatus } from './memreduct.js';
import { memoryStatus } from './memory.js';

const VERSION = '0.3.1';

const NOTE = 'Cleaning lasts when idle processes held the memory. Programs that are working read theirs straight back, '
  + 'so it does not make the PC faster in general.';

const tools = [
  {
    name: 'memory_status',
    title: 'Memory status',
    description: 'Report how much RAM this Windows PC has free right now, and what is using it. '
      + 'Returns totalMB, availableMB, commitUsedMB, commitLimitMB and topProcesses (the 8 largest, with name, pid and workingSetMB). '
      + 'Read-only, takes a few seconds, safe to call at any time. '
      + 'Use it before starting a memory-hungry job to see whether the job fits, or after a slowdown or out-of-memory error to see what holds the memory. '
      + 'It frees nothing: use clean_memory for that. To find out why a clean does not work, use memreduct_setup_check.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'clean_memory',
    title: 'Free RAM with Mem Reduct',
    description: 'Free physical RAM now by pressing the clean hotkey of the Mem Reduct app the user already runs. No admin prompt, no dialog; closes no program and deletes no file. '
      + 'Call it yourself, without asking, before starting a memory-hungry job (build, render, model inference, many parallel agents) that does not fit in available RAM, '
      + 'or once after an out-of-memory or "low virtual memory" failure, then retry the job once. '
      + 'Do not call it on a schedule, or just because memory use is high: memory in active use is read back within minutes. '
      + 'Side effect: every program\'s working set is trimmed and the file cache is dropped, so programs may be slower for a moment. '
      + `Waits up to 45 seconds for Mem Reduct to confirm; a ${COOLDOWN_SECONDS}-second cooldown is shared by all sessions. `
      + 'Returns cleaned, availableBeforeMB, availableAfterMB and freedMB; with needed_mb also fits. When cleaned is false, reason, hint or setup says why: relay setup problems to the user instead of retrying.',
    inputSchema: {
      type: 'object',
      properties: {
        needed_mb: {
          type: 'number',
          minimum: 0,
          description: 'RAM the next job needs, in MB (for example 6000). If that much is already available, nothing is cleaned; otherwise the result says whether the job fits after the clean. Omit it to clean regardless.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'memreduct_setup_check',
    title: 'Check the Mem Reduct setup',
    description: 'Check whether clean_memory can work on this PC: is Mem Reduct installed and running, and is its clean hotkey enabled? '
      + 'Returns ready, the hotkey in use, whether result logging is on, the time of the last clean, and problems, a list of exact steps for the user. '
      + 'Read-only; changes no setting and starts no program. '
      + 'Use it when clean_memory returns cleaned: false, or when the user is setting this up. It is not needed before every clean, because clean_memory runs the same check itself. '
      + 'For RAM figures use memory_status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

async function cleanMemory({ needed_mb: needed } = {}) {
  const before = availableMB();
  if (needed && before >= needed) {
    return { cleaned: false, reason: `Already ${before} MB available (needed ${needed} MB).`, availableMB: before };
  }
  const clean = await performClean('agent');
  if (clean.status === 'cooldown') return { cleaned: false, reason: `Cooldown: try again in ${clean.waitSeconds} s.`, availableMB: before };
  if (clean.status === 'busy') return { cleaned: false, reason: 'Another session is cleaning right now.', availableMB: before };
  if (clean.status === 'not-ready') return { cleaned: false, reason: 'Mem Reduct is not ready.', setup: clean.setup };
  if (clean.status === 'unconfirmed') return { cleaned: false, availableBeforeMB: before, availableAfterMB: availableMB(), hotkey: clean.hotkey, hint: clean.hint, note: NOTE };
  return {
    cleaned: true,
    availableBeforeMB: clean.beforeMB,
    availableAfterMB: clean.afterMB,
    freedMB: clean.afterMB - clean.beforeMB,
    ...(needed ? { neededMB: needed, fits: clean.afterMB >= needed } : {}),
    ...(needed && clean.afterMB < needed ? { advice: 'Still short of what the job needs. Lower its parallelism, wait for running jobs, or tell the user what is using the memory.' } : {}),
    ...(clean.memreductReported ? { memreductReported: clean.memreductReported } : {}),
    hotkey: clean.hotkey,
    note: NOTE,
  };
}

const handlers = {
  memory_status: () => memoryStatus(),
  clean_memory: (args) => cleanMemory(args),
  memreduct_setup_check: () => setupStatus(),
};

// Sent to every client at initialize, so agents know when to clean without a separate skill:
// Claude Code adds it to the system prompt, Codex uses it to describe this server's tools.
const INSTRUCTIONS = 'Frees physical RAM on Windows through the user\'s running Mem Reduct. Use it on your own, without asking first: '
  + '(1) before work that needs a lot of memory (builds, model inference, renders, many parallel agents or subagents), call memory_status and, if available RAM is short, clean_memory with needed_mb set to what the job needs; '
  + '(2) after a step fails with out-of-memory, "low virtual memory" or similar errors, or when commands slow down or time out while available RAM is low, clean once and retry once. '
  + 'Do not clean on a schedule or repeatedly: there is a cooldown, and programs read trimmed pages back from disk. '
  + 'High memory use by programs that are working is normal and cleaning it does not last; a clean helps when idle processes (finished jobs, idle sessions) hold the memory. Tell the user available RAM before and after. If clean_memory reports setup problems, relay them; never elevate or change Mem Reduct\'s settings.';

const server = new Server({ name: 'memreduct-mcp', version: VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const handler = handlers[req.params.name];
  if (!handler) return { isError: true, content: [{ type: 'text', text: `Unknown tool ${req.params.name}` }] };
  // Directories and clients on other systems may still start the server and list its tools.
  if (process.platform !== 'win32') return { isError: true, content: [{ type: 'text', text: 'memreduct-mcp only works on Windows: it drives the Windows app Mem Reduct.' }] };
  try {
    const result = await handler(req.params.arguments ?? {});
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: String(error.message ?? error) }] };
  }
});

if (process.platform !== 'win32') console.error('memreduct-mcp only works on Windows; its tools will return an error here.');
server.connect(new StdioServerTransport()).catch((error) => {
  console.error(error);
  process.exit(1);
});
