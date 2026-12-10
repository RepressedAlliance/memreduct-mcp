# Changelog

## 0.3.0 (unreleased)

A month of hook data showed that cleaning whenever memory ran low did not help: it mostly fired during heavy work, where a median 1.3 GB gain was down to 55 MB five minutes later, and the time under 1 GB available did not drop. High memory use while the PC works is fine; memory held by idle processes is what to free.

- Hooks clean only when idle processes (no CPU time over 4 seconds) hold at least 6% of RAM. Before heavy work they otherwise stay quiet; at the critical level they tell the agent the memory is in active use.
- No more reminders for memory that is merely high.
- After a clean that didn't last, freed nothing or wasn't confirmed, hooks back off for 30 (or 10) minutes instead of retrying at every step.
- The hotkey is pressed with SendKeys, which needs no compiling: Add-Type failed in about one press in five under memory pressure.
- The agent RAM monitor can clean once when you're away (10 minutes without input, CPU under 25%, under 25% available), checks whether that clean lasted, and backs off for 2 hours if it didn't. It no longer double counts Mem Reduct's cleans, reads only the end of Mem Reduct's log, and records CPU use and input idle time.
- README: turn off Mem Reduct's own automatic cleaning; with memory it can't free, it cleaned 16,549 times in one day on the test PC.

## 0.2.2 (unreleased)

- A clean under heavy memory pressure takes over 20 seconds; the wait for Mem Reduct's confirmation is now 45 seconds, so a clean that worked is no longer reported as failed.
- A command counts as heavy work by the program it runs, so `which blender` or a search for the word `ffmpeg` no longer triggers a clean.

## 0.2.0 (unreleased)

An agent with 0.1.1's instructions still never cleaned on its own in a 14-hour job, so cleaning no longer depends on the agent remembering to.

- Claude Code plugin hooks: clean before heavy work when under 25% available and after out-of-memory failures; tell the agent when under 15%; clean at the next step under 6%; say so when a clean did not hold instead of cleaning again. Thresholds are configurable, and `MEMREDUCT_MCP_HOOKS=off` disables the hooks.
- `clean_memory` with `needed_mb` now returns `fits`, and advice when the job still won't fit.
- Cooldown and a clean lock are shared by all sessions, in `%USERPROFILE%\.memreduct-mcp`.
- The agent RAM monitor records whether a clean came from the agent or a hook.

## 0.1.1 (2026-11-03)

- The server now tells every client when to clean (MCP `instructions`), so agents in Codex, Cursor and other clients use it on their own, not only Claude Code with the bundled skill. Claude Code adds it to the system prompt; Codex shows it as the description of the server's tools.
- `clean_memory`'s description and the skill say to clean without asking first, and also after commands slow down or time out while RAM is low.
- An empty, negative or non-numeric `MEMREDUCT_MCP_COOLDOWN` (such as an unexpanded config placeholder) falls back to 120 s instead of turning the cooldown off.
- New `tools/agent-ram-monitor` (in the repository, not the npm package): records agents' memory use and every Mem Reduct clean on your PC, to see what cleaning gives back in real use.

## 0.1.0 (2026-11-02)

First release.

- MCP server with three tools: `memory_status`, `clean_memory` and `memreduct_setup_check`.
- Cleans by pressing Mem Reduct's clean hotkey, so it works from an unelevated agent and shows no dialog. A clean counts only after Mem Reduct records it in `StatisticLastReduct`.
- `clean_memory` returns available RAM before and after, and Mem Reduct's own figure when its result log is on. It has a cooldown (`MEMREDUCT_MCP_COOLDOWN`, default 120 s) and skips the clean when `needed_mb` is already free.
- Claude Code plugin with a skill that tells Claude to clean only before memory-hungry jobs.
- Available from the plugin marketplace in this repository, from npm (`npx -y memreduct-mcp`) and as a `.mcpb` extension for Claude Desktop.
