// src/hook.js
var import_node_os3 = require("node:os");

// src/clean.js
var import_node_os2 = require("node:os");

// src/memreduct.js
var import_node_child_process = require("node:child_process");
var import_node_fs = require("node:fs");
var import_node_path = require("node:path");
var DEFAULT_INSTALL_DIR = "C:\\Program Files\\Mem Reduct";
var DEFAULT_HOTKEY = 624;
var HOTKEYF = { SHIFT: 1, CONTROL: 2, ALT: 4 };
function run(file, args, timeoutMs = 2e4) {
  return new Promise((resolve, reject) => {
    (0, import_node_child_process.execFile)(
      file,
      args,
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => error ? reject(new Error(`${file} failed: ${stderr || error.message}`)) : resolve(stdout)
    );
  });
}
function powershell(script, timeoutMs) {
  return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], timeoutMs);
}
async function installDir() {
  try {
    const out = await run("reg.exe", ["query", "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall", "/s", "/f", "Mem Reduct", "/v", "InstallLocation"]);
    const m = out.match(/InstallLocation\s+REG_(?:EXPAND_)?SZ\s+"?([^"\r\n]+)"?/);
    if (m && (0, import_node_fs.existsSync)((0, import_node_path.join)(m[1], "memreduct.exe"))) return m[1];
  } catch {
  }
  return (0, import_node_fs.existsSync)((0, import_node_path.join)(DEFAULT_INSTALL_DIR, "memreduct.exe")) ? DEFAULT_INSTALL_DIR : null;
}
function iniCandidates(dir) {
  const list = [];
  if (dir) list.push((0, import_node_path.join)(dir, "memreduct.ini"));
  if (process.env.APPDATA) list.push((0, import_node_path.join)(process.env.APPDATA, "Henry++", "Mem Reduct", "memreduct.ini"));
  return list;
}
function decode(buf) {
  if (buf[0] === 255 && buf[1] === 254) return buf.toString("utf16le").slice(1);
  if (buf.length > 1 && buf[1] === 0) return buf.toString("utf16le");
  return buf.toString("utf8");
}
function readIni(path) {
  const text = decode((0, import_node_fs.readFileSync)(path));
  const values = {};
  let section = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) section = line.slice(1, -1);
    else if (section === "memreduct" && line.includes("=")) {
      const i = line.indexOf("=");
      values[line.slice(0, i)] = line.slice(i + 1);
    }
  }
  return values;
}
function decodeHotkey(value) {
  const vk = value & 255;
  const flags = value >> 8 & 255;
  const names = [];
  if (flags & HOTKEYF.CONTROL) names.push("Ctrl");
  if (flags & HOTKEYF.ALT) names.push("Alt");
  if (flags & HOTKEYF.SHIFT) names.push("Shift");
  const key = vk >= 112 && vk <= 135 ? `F${vk - 111}` : vk >= 48 && vk <= 90 ? String.fromCharCode(vk) : `VK_0x${vk.toString(16)}`;
  return { vk, ctrl: !!(flags & HOTKEYF.CONTROL), alt: !!(flags & HOTKEYF.ALT), shift: !!(flags & HOTKEYF.SHIFT), label: [...names, key].join("+") };
}
function lastLoggedClean(iniPath) {
  try {
    const text = decode((0, import_node_fs.readFileSync)((0, import_node_path.join)(iniPath, "..", "memreduct_debug.log")));
    const line = text.split(/\r?\n/).filter((l) => l.startsWith('"Info"') && l.includes("Cleanup (")).pop();
    if (!line) return null;
    const [, time, reason, , amount] = line.split('","').map((s) => s.replace(/^"|"$/g, ""));
    return { time, reason, amount };
  } catch {
    return null;
  }
}
async function isRunning() {
  const out = await run("tasklist.exe", ["/FI", "IMAGENAME eq memreduct.exe", "/FO", "CSV", "/NH"]);
  return /memreduct\.exe/i.test(out);
}
async function setupStatus() {
  const dir = await installDir();
  const iniPath = iniCandidates(dir).find((p) => (0, import_node_fs.existsSync)(p)) ?? null;
  const ini = iniPath ? readIni(iniPath) : {};
  const hotkeyEnabled = ini.HotkeyCleanEnable === "true";
  const hotkey = decodeHotkey(Number(ini.HotkeyClean ?? DEFAULT_HOTKEY));
  const running = dir ? await isRunning() : false;
  const problems = [];
  if (!dir) problems.push("Mem Reduct is not installed. Install it from https://github.com/henrypp/memreduct/releases.");
  if (dir && !running) problems.push('Mem Reduct is not running. Start it (it asks for administrator rights once) and keep it in the tray; enable "Load on system startup" in its settings to keep it there.');
  if (dir && !hotkeyEnabled) problems.push('The clean hotkey is off. In Mem Reduct: Settings > Hotkeys > enable "Clean memory" (any key combination; a rarely used one such as Ctrl+Alt+Shift+F12 is safest), then click OK.');
  return {
    ready: problems.length === 0,
    installDir: dir,
    iniPath,
    running,
    hotkeyEnabled,
    hotkey: hotkey.label,
    // Optional: lets clean_memory also return the amount Mem Reduct itself reports
    resultLogging: ini.LogCleanResults === "true",
    lastCleanUnix: ini.StatisticLastReduct ? Number(ini.StatisticLastReduct) : null,
    problems
  };
}
function sendKeysText(hk) {
  let key = null;
  if (hk.vk >= 112 && hk.vk <= 135) key = `{F${hk.vk - 111}}`;
  else if (hk.vk >= 48 && hk.vk <= 57 || hk.vk >= 65 && hk.vk <= 90) key = String.fromCharCode(hk.vk).toLowerCase();
  if (!key) return null;
  return `${hk.ctrl ? "^" : ""}${hk.alt ? "%" : ""}${hk.shift ? "+" : ""}${key}`;
}
async function pressHotkey(hk) {
  const keys = sendKeysText(hk);
  if (keys) {
    try {
      await powershell(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${keys}')`);
      return;
    } catch {
    }
  }
  const down = [hk.ctrl && 17, hk.alt && 18, hk.shift && 16, hk.vk].filter(Boolean);
  const press = down.map((k) => `[MemReductMcp.K]::keybd_event(${k},0,0,[UIntPtr]::Zero)`).join(";");
  const release = [...down].reverse().map((k) => `[MemReductMcp.K]::keybd_event(${k},0,2,[UIntPtr]::Zero)`).join(";");
  await powershell(
    `Add-Type -Namespace MemReductMcp -Name K -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, System.UIntPtr extra);';${press};${release}`
  );
}
async function triggerClean(timeoutMs = 45e3) {
  const status = await setupStatus();
  if (!status.ready) return { triggered: false, status };
  const hk = decodeHotkey(Number(readIni(status.iniPath).HotkeyClean ?? DEFAULT_HOTKEY));
  await pressHotkey(hk);
  const before = status.lastCleanUnix;
  const logBefore = status.resultLogging ? JSON.stringify(lastLoggedClean(status.iniPath)) : null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    const now = readIni(status.iniPath).StatisticLastReduct;
    if (now && Number(now) !== before) {
      let logged = null;
      for (let i = 0; status.resultLogging && i < 12; i++) {
        const entry = lastLoggedClean(status.iniPath);
        if (entry && JSON.stringify(entry) !== logBefore) {
          logged = entry;
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      return {
        triggered: true,
        confirmed: true,
        hotkey: hk.label,
        lastCleanUnix: Number(now),
        ...logged && logged.reason === "Cleanup (Hotkey)" ? { memreductReported: logged.amount } : {}
      };
    }
  }
  return {
    triggered: true,
    confirmed: false,
    hotkey: hk.label,
    hint: "Mem Reduct did not record a clean within 45 seconds. Likely causes: another program owns the same hotkey, an elevated window (for example Task Manager) has keyboard focus so Windows blocked the key press, or the workstation is locked."
  };
}

// src/state.js
var import_node_fs2 = require("node:fs");
var import_node_os = require("node:os");
var import_node_path2 = require("node:path");
var DATA_DIR = process.env.MEMREDUCT_MCP_DATA_DIR || (0, import_node_path2.join)((0, import_node_os.homedir)(), ".memreduct-mcp");
var STATE = (0, import_node_path2.join)(DATA_DIR, "state.json");
var LOCK = (0, import_node_path2.join)(DATA_DIR, "clean.lock");
var LOG = (0, import_node_path2.join)(DATA_DIR, "hook-log.jsonl");
var LOCK_STALE_MS = 6e4;
function readState() {
  try {
    return JSON.parse((0, import_node_fs2.readFileSync)(STATE, "utf8"));
  } catch {
    return {};
  }
}
function writeState(state) {
  (0, import_node_fs2.mkdirSync)(DATA_DIR, { recursive: true });
  const tmp = `${STATE}.${process.pid}.tmp`;
  (0, import_node_fs2.writeFileSync)(tmp, JSON.stringify(state));
  try {
    (0, import_node_fs2.renameSync)(tmp, STATE);
  } catch {
    (0, import_node_fs2.writeFileSync)(STATE, JSON.stringify(state));
    try {
      (0, import_node_fs2.unlinkSync)(tmp);
    } catch {
    }
  }
}
function updateState(change) {
  const state = readState();
  change(state);
  writeState(state);
}
function acquireCleanLock() {
  (0, import_node_fs2.mkdirSync)(DATA_DIR, { recursive: true });
  try {
    if (Date.now() - (0, import_node_fs2.statSync)(LOCK).mtimeMs > LOCK_STALE_MS) (0, import_node_fs2.unlinkSync)(LOCK);
  } catch {
  }
  try {
    (0, import_node_fs2.closeSync)((0, import_node_fs2.openSync)(LOCK, "wx"));
  } catch {
    return null;
  }
  return () => {
    try {
      (0, import_node_fs2.unlinkSync)(LOCK);
    } catch {
    }
  };
}
function logEvent(record) {
  try {
    (0, import_node_fs2.mkdirSync)(DATA_DIR, { recursive: true });
    (0, import_node_fs2.appendFileSync)(LOG, `${JSON.stringify({ t: (/* @__PURE__ */ new Date()).toISOString(), ...record })}
`);
  } catch {
  }
}

// src/clean.js
var envCooldown = Number(process.env.MEMREDUCT_MCP_COOLDOWN);
var COOLDOWN_SECONDS = process.env.MEMREDUCT_MCP_COOLDOWN && envCooldown >= 0 ? envCooldown : 120;
var availableMB = () => Math.round((0, import_node_os2.freemem)() / 1048576);
async function performClean(by) {
  const beforeMB = availableMB();
  const release = acquireCleanLock();
  if (!release) return { status: "busy", beforeMB };
  try {
    const wait = Math.ceil(COOLDOWN_SECONDS - (Date.now() - (readState().lastClean ?? 0)) / 1e3);
    if (wait > 0) return { status: "cooldown", waitSeconds: wait, beforeMB };
    updateState((s) => {
      s.pressAt = Date.now();
      s.by = by;
    });
    const result = await triggerClean();
    if (!result.triggered) return { status: "not-ready", setup: result.status, beforeMB };
    updateState((s) => {
      s.lastClean = Date.now();
      s.beforeMB = beforeMB;
      s.afterMB = void 0;
    });
    if (!result.confirmed) return { status: "unconfirmed", hint: result.hint, hotkey: result.hotkey, beforeMB };
    await new Promise((r) => setTimeout(r, 1500));
    const afterMB = availableMB();
    updateState((s) => {
      s.afterMB = afterMB;
    });
    return { status: "cleaned", beforeMB, afterMB, hotkey: result.hotkey, memreductReported: result.memreductReported };
  } finally {
    release();
  }
}

// src/idle.js
var SAMPLE_SECONDS = 4;
var SCRIPT = `
$a = @{}; foreach ($p in Get-Process) { try { $a[$p.Id] = $p.TotalProcessorTime.TotalSeconds } catch { } }
Start-Sleep -Seconds ${SAMPLE_SECONDS}
$idle = 0; $active = 0; $names = @{}
foreach ($p in Get-Process) {
  $ws = $p.WorkingSet64; if ($ws -lt 30MB -or $p.Id -eq $PID) { continue }
  $cpu = $null; try { $cpu = $p.TotalProcessorTime.TotalSeconds } catch { }
  if ($null -ne $cpu -and $a.ContainsKey($p.Id) -and ($cpu - $a[$p.Id]) -lt 0.05) {
    $idle += $ws; $names[$p.ProcessName] = $names[$p.ProcessName] + $ws
  } else { $active += $ws }
}
$top = $names.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 3 | ForEach-Object { '{0} {1:N1} GB' -f $_.Key, ($_.Value / 1GB) }
[pscustomobject]@{ idleMB = [math]::Round($idle / 1MB); activeMB = [math]::Round($active / 1MB); topIdle = @($top) } | ConvertTo-Json -Compress`;
async function estimateIdle() {
  try {
    return JSON.parse(await powershell(SCRIPT, 3e4));
  } catch {
    return null;
  }
}

// src/policy.js
var num = (name, fallback) => {
  const v = Number(process.env[name]);
  return process.env[name] && v >= 0 ? v : fallback;
};
var defaults = () => ({
  needPct: num("MEMREDUCT_MCP_NEED_PCT", 25),
  // before heavy work below this, consider a clean
  criticalPct: num("MEMREDUCT_MCP_CRITICAL_PCT", 6),
  // at any step below this, consider a clean
  idleMinPct: num("MEMREDUCT_MCP_IDLE_MIN_PCT", 6),
  // clean only if idle processes hold this much
  idleMinMB: 800,
  holdMinutes: 5,
  // no second clean this soon
  backoffMinutes: 30,
  // after a clean that didn't hold or freed nothing
  repeatMinutes: 15
  // reminders per session at most this often
});
var HEAVY_TOOLS = /^(Agent|Task|Workflow)$|^mcp__.*start_process$/;
var SHELL_TOOLS = /^(Bash|PowerShell)$/;
var HEAVY_PROGRAMS = /* @__PURE__ */ new Set(["blender", "ffmpeg", "melt", "handbrakecli", "ollama", "llama-server", "llama-cli", "whisper", "webpack", "tsc", "gradle", "gradlew", "mvn", "mvnw", "msbuild", "ninja", "pytest", "playwright"]);
var HEAVY_INVOCATION = /^(docker\s+(build|compose)|cargo\s+(build|test)|(npm|pnpm|yarn|bun)\s+(run\s+)?(build|test)|npx\s+(tsc|webpack|playwright|vite\s+build|next\s+build)|next\s+build|vite\s+build|dotnet\s+(build|test)|cmake\s+--build)\b/i;
var HEAVY_PYTHON = /^python\S*\s.*\b(torch|tensorflow|transformers|whisper|comfyui|train)\b/i;
var COMMAND_PREFIX = /^(?:\w+=\S*\s+|timeout\s+\S+\s+|nice\s+|time\s+|exec\s+|do\s+|then\s+|else\s+|&\s*)/;
var MEMORY_ERROR = /out of memory|outofmemory|MemoryError|low virtual memory|bad_alloc|cannot allocate memory|insufficient memory|not enough memory|ENOMEM|0xC0000017|paging file is too small|heap out of memory/i;
var NOT_SYSTEM_RAM = /CUDA|VRAM|GPU|OptiX|Cg C\d+|shader/i;
function isHeavySegment(raw) {
  let segment = raw.trim();
  while (COMMAND_PREFIX.test(segment)) segment = segment.replace(COMMAND_PREFIX, "");
  const match = /^"([^"]+)"|^'([^']+)'|^(\S+)/.exec(segment);
  if (!match) return false;
  const program = (match[1] ?? match[2] ?? match[3]).split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
  const normalized = `${program}${segment.slice(match[0].length)}`;
  return HEAVY_PROGRAMS.has(program) || HEAVY_INVOCATION.test(normalized) || HEAVY_PYTHON.test(normalized);
}
function isHeavy(toolName, toolInput = {}) {
  if (HEAVY_TOOLS.test(toolName)) return true;
  if (!SHELL_TOOLS.test(toolName)) return false;
  if (toolInput.run_in_background === true) return true;
  return String(toolInput.command ?? "").split(/&&|\|\||[;\n|]/).some(isHeavySegment);
}
function isMemoryError(text) {
  const s = String(text ?? "");
  return MEMORY_ERROR.test(s) && !NOT_SYSTEM_RAM.test(s);
}
function decide({ event, toolName, toolInput, error, availMB, totalMB, now, session, state }, config = defaults()) {
  const pct = availMB / totalMB * 100;
  let next = state;
  const sinceClean = now - (state.lastClean ?? 0);
  if (state.lastClean && state.heldChecked !== state.lastClean && sinceClean >= 2 * 6e4 && sinceClean <= 15 * 6e4 && Number.isFinite(state.beforeMB) && Number.isFinite(state.afterMB)) {
    const kept = availMB - state.beforeMB;
    const gained = state.afterMB - state.beforeMB;
    next = { ...state, heldChecked: state.lastClean };
    if (gained > 0 && kept < gained * 0.3) next.backoffUntil = now + config.backoffMinutes * 6e4;
  }
  const blocked = sinceClean < config.holdMinutes * 6e4 || now < (next.backoffUntil ?? 0);
  const result = (action, kind) => ({ action, kind, state: next });
  if (event === "PostToolUseFailure") {
    if (!isMemoryError(error)) return result("none");
    return blocked ? result("remind", "oom-recent") : result("check", "after-oom");
  }
  if (event === "PreToolUse") {
    if (!isHeavy(toolName, toolInput) || pct >= config.needPct || blocked) return result("none");
    return result("check", "before-job");
  }
  if (pct >= config.criticalPct) return result("none");
  return blocked ? result("remind", "near-limit") : result("check", "critical");
}
function afterCheck(kind, idle, totalMB, config = defaults()) {
  const enough = idle && idle.idleMB >= Math.max(config.idleMinMB, totalMB * config.idleMinPct / 100);
  if (enough) return "clean";
  return kind === "before-job" ? "none" : "remind";
}
function allowReminder(state, session, now, config = defaults()) {
  const last = state.sessions?.[session]?.lastWarn ?? 0;
  if (now - last < config.repeatMinutes * 6e4) return { allowed: false, state };
  const sessions = {};
  for (const [id, s] of Object.entries(state.sessions ?? {})) if (now - s.lastWarn < 864e5) sessions[id] = s;
  sessions[session] = { lastWarn: now };
  return { allowed: true, state: { ...state, sessions } };
}
var gb = (mb) => `${(mb / 1024).toFixed(1)} GB`;
function describe(kind, { beforeMB, afterMB, availMB, totalMB, minutesSinceClean, idle, setupProblems, hint }) {
  const of = (mb) => `${gb(mb)} of ${gb(totalMB)} (${Math.round(mb / totalMB * 100)}%)`;
  const idleText = idle?.topIdle?.length ? ` Idle processes held ${gb(idle.idleMB)} (${idle.topIdle.join(", ")}).` : "";
  const busyText = idle ? ` Programs actively using memory hold ${gb(idle.activeMB)}; that is normal while they work.` : "";
  switch (kind) {
    case "before-job":
    case "critical":
    case "after-oom": {
      const opening = { "before-job": "before this step", critical: "because memory was critically low", "after-oom": "after this out-of-memory failure" }[kind];
      const close = kind === "after-oom" ? " Retrying the failed step once is reasonable if it now fits." : "";
      return `memreduct freed RAM held by idle processes ${opening}: available went from ${gb(beforeMB)} to ${of(afterMB)}.${close}`;
    }
    case "no-gain":
      return `memreduct ran a clean, but available RAM went from ${gb(beforeMB)} to ${of(afterMB)}: the memory is in active use, so cleaning can't free it. If the next steps need more, lower parallelism or wait for running jobs.`;
    case "critical-active":
      return `Available RAM is ${of(availMB)}, and little of it is held by idle processes, so cleaning would not help.${busyText} If the next steps need more memory, lower parallelism or wait for running jobs to finish; tell the user if something unexpected is using it.`;
    case "near-limit":
      return `Available RAM is ${of(availMB)}. A clean ${minutesSinceClean} min ago did not last, so the memory is in active use and another clean would not help. If the next steps need more, lower parallelism or wait for running jobs to finish.`;
    case "oom-active":
    case "oom-recent":
      return `This failure looks like out-of-memory, and available RAM is ${of(availMB)}, mostly in active use, so a clean would not help.${busyText} Retry once with lower parallelism, or wait for running jobs to finish.`;
    case "cannot-clean":
      return `Available RAM is ${of(availMB)}, but memreduct could not clean: ${setupProblems?.join(" ") || hint || "another clean is in progress."}`;
    default:
      return "";
  }
}

// src/hook.js
var MEANINGFUL_GAIN_MB = 300;
var MINUTE = 6e4;
var readStdin = () => new Promise((resolve) => {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    data += chunk;
  });
  process.stdin.on("end", () => resolve(data));
  process.stdin.on("error", () => resolve(""));
});
function respond(event, context, userNote) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: event, additionalContext: context },
    ...userNote ? { systemMessage: userNote } : {}
  }));
}
function remind(event, session, kind, details) {
  let allowed = false;
  updateState((s) => {
    const r = allowReminder(s, session, Date.now());
    allowed = r.allowed;
    Object.assign(s, r.state);
  });
  if (!allowed) return;
  logEvent({ event, session, availMB: details.availMB, kind, action: "remind" });
  respond(event, describe(kind, details));
}
var backOff = (minutes) => updateState((s) => {
  s.backoffUntil = Date.now() + minutes * MINUTE;
});
async function main() {
  if (process.platform !== "win32" || process.env.MEMREDUCT_MCP_HOOKS === "off") return;
  const input = JSON.parse(await readStdin() || "{}");
  const event = input.hook_event_name;
  const session = input.session_id ?? "unknown";
  const toolName = input.tool_name;
  const totalMB = Math.round((0, import_node_os3.totalmem)() / 1048576);
  const availMB = Math.round((0, import_node_os3.freemem)() / 1048576);
  const now = Date.now();
  const state = readState();
  const result = decide({ event, toolName, toolInput: input.tool_input, error: input.error, availMB, totalMB, now, session, state });
  if (result.state !== state) writeState(result.state);
  if (result.action === "none") return;
  const minutesSinceClean = Math.max(1, Math.round((now - (state.lastClean ?? 0)) / MINUTE));
  if (result.action === "remind") {
    remind(event, session, result.kind, { availMB, totalMB, minutesSinceClean });
    return;
  }
  const idle = await estimateIdle();
  const next = afterCheck(result.kind, idle, totalMB);
  if (next === "none") return;
  if (next === "remind") {
    remind(event, session, result.kind === "after-oom" ? "oom-active" : "critical-active", { availMB, totalMB, idle });
    return;
  }
  const clean = await performClean(`hook:${result.kind}`);
  if (clean.status === "busy" || clean.status === "cooldown") return;
  logEvent({ event, tool: toolName, session, availMB, totalMB, kind: result.kind, idleMB: idle?.idleMB, action: "clean", status: clean.status, beforeMB: clean.beforeMB, afterMB: clean.afterMB, reported: clean.memreductReported });
  if (clean.status === "cleaned") {
    const gained = clean.afterMB - clean.beforeMB >= MEANINGFUL_GAIN_MB;
    if (!gained) backOff(30);
    const text = describe(gained ? result.kind : "no-gain", { ...clean, totalMB, idle });
    respond(event, text, text);
  } else {
    backOff(clean.status === "not-ready" ? 60 : 10);
    respond(event, describe("cannot-clean", { availMB, totalMB, setupProblems: clean.setup?.problems, hint: clean.hint }));
  }
}
main().catch((error) => logEvent({ action: "error", message: String(error?.message ?? error) }));
