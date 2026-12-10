// Claude Code / Codex hook: reads the event on stdin and, when memory is about to be needed
// and idle processes hold enough of it, cleans and tells the agent. Agents can't feel memory
// pressure and don't think about it during a long job, so this runs at each of their steps.
// It must never get in the agent's way: any failure exits 0 with no output, and the common
// case only reads os.freemem().
import { freemem, totalmem } from 'node:os';
import { performClean } from './clean.js';
import { estimateIdle } from './idle.js';
import { afterCheck, allowReminder, decide, describe } from './policy.js';
import { logEvent, readState, updateState, writeState } from './state.js';

const MEANINGFUL_GAIN_MB = 300;
const MINUTE = 60000;

const readStdin = () => new Promise((resolve) => {
  let data = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { data += chunk; });
  process.stdin.on('end', () => resolve(data));
  process.stdin.on('error', () => resolve(''));
});

function respond(event, context, userNote) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: event, additionalContext: context },
    ...(userNote ? { systemMessage: userNote } : {}),
  }));
}

// Reminders are rate-limited per session, re-reading state that may have changed meanwhile.
function remind(event, session, kind, details) {
  let allowed = false;
  updateState((s) => {
    const r = allowReminder(s, session, Date.now());
    allowed = r.allowed;
    Object.assign(s, r.state);
  });
  if (!allowed) return;
  logEvent({ event, session, availMB: details.availMB, kind, action: 'remind' });
  respond(event, describe(kind, details));
}

const backOff = (minutes) => updateState((s) => { s.backoffUntil = Date.now() + minutes * MINUTE; });

async function main() {
  if (process.platform !== 'win32' || process.env.MEMREDUCT_MCP_HOOKS === 'off') return;
  const input = JSON.parse((await readStdin()) || '{}');
  const event = input.hook_event_name;
  const session = input.session_id ?? 'unknown';
  const toolName = input.tool_name;
  const totalMB = Math.round(totalmem() / 1048576);
  const availMB = Math.round(freemem() / 1048576);
  const now = Date.now();
  const state = readState();

  const result = decide({ event, toolName, toolInput: input.tool_input, error: input.error, availMB, totalMB, now, session, state });
  if (result.state !== state) writeState(result.state);
  if (result.action === 'none') return;

  const minutesSinceClean = Math.max(1, Math.round((now - (state.lastClean ?? 0)) / MINUTE));
  if (result.action === 'remind') {
    remind(event, session, result.kind, { availMB, totalMB, minutesSinceClean });
    return;
  }

  // 'check': would a clean last? Only if idle processes hold enough of the memory.
  const idle = await estimateIdle();
  const next = afterCheck(result.kind, idle, totalMB);
  if (next === 'none') return;
  if (next === 'remind') {
    remind(event, session, result.kind === 'after-oom' ? 'oom-active' : 'critical-active', { availMB, totalMB, idle });
    return;
  }

  const clean = await performClean(`hook:${result.kind}`);
  if (clean.status === 'busy' || clean.status === 'cooldown') return; // another session just cleaned
  logEvent({ event, tool: toolName, session, availMB, totalMB, kind: result.kind, idleMB: idle?.idleMB, action: 'clean', status: clean.status, beforeMB: clean.beforeMB, afterMB: clean.afterMB, reported: clean.memreductReported });
  if (clean.status === 'cleaned') {
    // Under heavy load a clean can free nothing, or be outrun while it runs. Say so, and wait.
    const gained = clean.afterMB - clean.beforeMB >= MEANINGFUL_GAIN_MB;
    if (!gained) backOff(30);
    const text = describe(gained ? result.kind : 'no-gain', { ...clean, totalMB, idle });
    respond(event, text, text);
  } else {
    // Not confirmed (often a locked screen or Mem Reduct already busy) or not set up: retrying
    // at every step would only queue up more presses.
    backOff(clean.status === 'not-ready' ? 60 : 10);
    respond(event, describe('cannot-clean', { availMB, totalMB, setupProblems: clean.setup?.problems, hint: clean.hint }));
  }
}

main().catch((error) => logEvent({ action: 'error', message: String(error?.message ?? error) }));
