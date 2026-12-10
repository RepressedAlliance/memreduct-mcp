// Decides what a hook does, from the event and the memory figures. No I/O, so it can be tested.
//
// High memory use is fine while the PC is doing real work, and cleaning memory that is in
// active use only makes programs read it back within minutes. So a hook cleans only when
// memory is about to be needed (heavy work starting, critically low, an out-of-memory
// failure) AND idle processes hold enough of it for a clean to last. Otherwise it stays out
// of the way, and at the critical level tells the agent that the memory is in use.

const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return process.env[name] && v >= 0 ? v : fallback;
};

export const defaults = () => ({
  needPct: num('MEMREDUCT_MCP_NEED_PCT', 25), // before heavy work below this, consider a clean
  criticalPct: num('MEMREDUCT_MCP_CRITICAL_PCT', 6), // at any step below this, consider a clean
  idleMinPct: num('MEMREDUCT_MCP_IDLE_MIN_PCT', 6), // clean only if idle processes hold this much
  idleMinMB: 800,
  holdMinutes: 5, // no second clean this soon
  backoffMinutes: 30, // after a clean that didn't hold or freed nothing
  repeatMinutes: 15, // reminders per session at most this often
});

const HEAVY_TOOLS = /^(Agent|Task|Workflow)$|^mcp__.*start_process$/;
const SHELL_TOOLS = /^(Bash|PowerShell)$/;
const HEAVY_PROGRAMS = new Set(['blender', 'ffmpeg', 'melt', 'handbrakecli', 'ollama', 'llama-server', 'llama-cli', 'whisper', 'webpack', 'tsc', 'gradle', 'gradlew', 'mvn', 'mvnw', 'msbuild', 'ninja', 'pytest', 'playwright']);
const HEAVY_INVOCATION = /^(docker\s+(build|compose)|cargo\s+(build|test)|(npm|pnpm|yarn|bun)\s+(run\s+)?(build|test)|npx\s+(tsc|webpack|playwright|vite\s+build|next\s+build)|next\s+build|vite\s+build|dotnet\s+(build|test)|cmake\s+--build)\b/i;
const HEAVY_PYTHON = /^python\S*\s.*\b(torch|tensorflow|transformers|whisper|comfyui|train)\b/i;
const COMMAND_PREFIX = /^(?:\w+=\S*\s+|timeout\s+\S+\s+|nice\s+|time\s+|exec\s+|do\s+|then\s+|else\s+|&\s*)/;
// Graphics and GPU memory errors are not helped by freeing system RAM.
const MEMORY_ERROR = /out of memory|outofmemory|MemoryError|low virtual memory|bad_alloc|cannot allocate memory|insufficient memory|not enough memory|ENOMEM|0xC0000017|paging file is too small|heap out of memory/i;
const NOT_SYSTEM_RAM = /CUDA|VRAM|GPU|OptiX|Cg C\d+|shader/i;

// Looks at the program each part of a command runs, so "which blender" or a search for the
// word "ffmpeg" doesn't count as a render.
function isHeavySegment(raw) {
  let segment = raw.trim();
  while (COMMAND_PREFIX.test(segment)) segment = segment.replace(COMMAND_PREFIX, '');
  const match = /^"([^"]+)"|^'([^']+)'|^(\S+)/.exec(segment);
  if (!match) return false;
  const program = (match[1] ?? match[2] ?? match[3]).split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
  const normalized = `${program}${segment.slice(match[0].length)}`;
  return HEAVY_PROGRAMS.has(program) || HEAVY_INVOCATION.test(normalized) || HEAVY_PYTHON.test(normalized);
}

export function isHeavy(toolName, toolInput = {}) {
  if (HEAVY_TOOLS.test(toolName)) return true;
  if (!SHELL_TOOLS.test(toolName)) return false;
  if (toolInput.run_in_background === true) return true;
  return String(toolInput.command ?? '').split(/&&|\|\||[;\n|]/).some(isHeavySegment);
}

export function isMemoryError(text) {
  const s = String(text ?? '');
  return MEMORY_ERROR.test(s) && !NOT_SYSTEM_RAM.test(s);
}

/**
 * First step. Returns { action: 'none' | 'check' | 'remind', kind, state }. 'check' means:
 * measure idle memory, then call afterCheck. state is the updated shared state (the same
 * object when nothing changed).
 */
export function decide({ event, toolName, toolInput, error, availMB, totalMB, now, session, state }, config = defaults()) {
  const pct = (availMB / totalMB) * 100;
  let next = state;

  // Did the last clean hold? Checked once, 2 to 15 minutes after it.
  const sinceClean = now - (state.lastClean ?? 0);
  if (state.lastClean && state.heldChecked !== state.lastClean && sinceClean >= 2 * 60000 && sinceClean <= 15 * 60000
      && Number.isFinite(state.beforeMB) && Number.isFinite(state.afterMB)) {
    const kept = availMB - state.beforeMB;
    const gained = state.afterMB - state.beforeMB;
    next = { ...state, heldChecked: state.lastClean };
    if (gained > 0 && kept < gained * 0.3) next.backoffUntil = now + config.backoffMinutes * 60000;
  }

  const blocked = sinceClean < config.holdMinutes * 60000 || now < (next.backoffUntil ?? 0);
  const result = (action, kind) => ({ action, kind, state: next });

  if (event === 'PostToolUseFailure') {
    if (!isMemoryError(error)) return result('none');
    return blocked ? result('remind', 'oom-recent') : result('check', 'after-oom');
  }
  if (event === 'PreToolUse') {
    if (!isHeavy(toolName, toolInput) || pct >= config.needPct || blocked) return result('none');
    return result('check', 'before-job');
  }
  if (pct >= config.criticalPct) return result('none');
  return blocked ? result('remind', 'near-limit') : result('check', 'critical');
}

/** Second step, once idle memory is measured. Returns 'clean', 'remind' or 'none'. */
export function afterCheck(kind, idle, totalMB, config = defaults()) {
  const enough = idle && idle.idleMB >= Math.max(config.idleMinMB, (totalMB * config.idleMinPct) / 100);
  if (enough) return 'clean';
  return kind === 'before-job' ? 'none' : 'remind';
}

/** Rate-limits reminders per session. Returns { allowed, state }. */
export function allowReminder(state, session, now, config = defaults()) {
  const last = state.sessions?.[session]?.lastWarn ?? 0;
  if (now - last < config.repeatMinutes * 60000) return { allowed: false, state };
  const sessions = {};
  for (const [id, s] of Object.entries(state.sessions ?? {})) if (now - s.lastWarn < 86400000) sessions[id] = s;
  sessions[session] = { lastWarn: now };
  return { allowed: true, state: { ...state, sessions } };
}

const gb = (mb) => `${(mb / 1024).toFixed(1)} GB`;

export function describe(kind, { beforeMB, afterMB, availMB, totalMB, minutesSinceClean, idle, setupProblems, hint }) {
  const of = (mb) => `${gb(mb)} of ${gb(totalMB)} (${Math.round((mb / totalMB) * 100)}%)`;
  const idleText = idle?.topIdle?.length ? ` Idle processes held ${gb(idle.idleMB)} (${idle.topIdle.join(', ')}).` : '';
  const busyText = idle ? ` Programs actively using memory hold ${gb(idle.activeMB)}; that is normal while they work.` : '';
  switch (kind) {
    case 'before-job':
    case 'critical':
    case 'after-oom': {
      const opening = { 'before-job': 'before this step', critical: 'because memory was critically low', 'after-oom': 'after this out-of-memory failure' }[kind];
      const close = kind === 'after-oom' ? ' Retrying the failed step once is reasonable if it now fits.' : '';
      return `memreduct freed RAM held by idle processes ${opening}: available went from ${gb(beforeMB)} to ${of(afterMB)}.${close}`;
    }
    case 'no-gain':
      return `memreduct ran a clean, but available RAM went from ${gb(beforeMB)} to ${of(afterMB)}: the memory is in active use, so cleaning can't free it. If the next steps need more, lower parallelism or wait for running jobs.`;
    case 'critical-active':
      return `Available RAM is ${of(availMB)}, and little of it is held by idle processes, so cleaning would not help.${busyText} If the next steps need more memory, lower parallelism or wait for running jobs to finish; tell the user if something unexpected is using it.`;
    case 'near-limit':
      return `Available RAM is ${of(availMB)}. A clean ${minutesSinceClean} min ago did not last, so the memory is in active use and another clean would not help. If the next steps need more, lower parallelism or wait for running jobs to finish.`;
    case 'oom-active':
    case 'oom-recent':
      return `This failure looks like out-of-memory, and available RAM is ${of(availMB)}, mostly in active use, so a clean would not help.${busyText} Retry once with lower parallelism, or wait for running jobs to finish.`;
    case 'cannot-clean':
      return `Available RAM is ${of(availMB)}, but memreduct could not clean: ${setupProblems?.join(' ') || hint || 'another clean is in progress.'}`;
    default:
      return '';
  }
}
