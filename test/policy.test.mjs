// The hook's decisions, without touching memory or Mem Reduct. npm run test:policy
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { afterCheck, allowReminder, decide, describe, isHeavy, isMemoryError } from '../src/policy.js';

const MIN = 60000;
const base = { totalMB: 16000, now: 100 * MIN, session: 's1', state: {} };
const run = (over) => decide({ ...base, event: 'PostToolBatch', availMB: 8000, ...over });

test('plenty of memory: nothing happens', () => {
  assert.equal(run({}).action, 'none');
  assert.equal(run({ event: 'PreToolUse', toolName: 'Agent' }).action, 'none');
});

test('high but not critical memory use is left alone, even for minutes', () => {
  assert.equal(run({ availMB: 1500 }).action, 'none');
  assert.equal(run({ availMB: 1000 }).action, 'none');
});

test('before heavy work below 25%: measure idle memory first', () => {
  const r = run({ event: 'PreToolUse', toolName: 'Agent', availMB: 3500 });
  assert.deepEqual([r.action, r.kind], ['check', 'before-job']);
});

test('light tool below 25%: nothing', () => {
  assert.equal(run({ event: 'PreToolUse', toolName: 'Bash', toolInput: { command: 'ls' }, availMB: 3500 }).action, 'none');
});

test('critical at any step: measure idle memory first', () => {
  const r = run({ availMB: 800 });
  assert.deepEqual([r.action, r.kind], ['check', 'critical']);
});

test('clean only when idle processes hold enough memory', () => {
  assert.equal(afterCheck('before-job', { idleMB: 2000, activeMB: 9000 }, 16000), 'clean');
  assert.equal(afterCheck('before-job', { idleMB: 300, activeMB: 9000 }, 16000), 'none');
  assert.equal(afterCheck('critical', { idleMB: 300, activeMB: 9000 }, 16000), 'remind');
  assert.equal(afterCheck('after-oom', null, 16000), 'remind');
});

test('right after a clean: no second clean; critical tells the agent instead', () => {
  const state = { lastClean: base.now - 2 * MIN };
  assert.equal(run({ event: 'PreToolUse', toolName: 'Agent', availMB: 1500, state }).action, 'none');
  assert.deepEqual([run({ availMB: 500, state }).action, run({ availMB: 500, state }).kind], ['remind', 'near-limit']);
});

test('a clean that did not hold starts a 30-minute back-off', () => {
  const state = { lastClean: base.now - 6 * MIN, beforeMB: 1000, afterMB: 5000 };
  const r = run({ availMB: 1200, state });
  assert.equal(r.state.heldChecked, state.lastClean);
  assert.ok(r.state.backoffUntil > base.now);
  const later = run({ event: 'PreToolUse', toolName: 'Agent', availMB: 1200, now: base.now + 10 * MIN, state: r.state });
  assert.equal(later.action, 'none');
  const after = run({ event: 'PreToolUse', toolName: 'Agent', availMB: 1200, now: base.now + 40 * MIN, state: r.state });
  assert.equal(after.action, 'check');
});

test('a clean that held does not back off', () => {
  const state = { lastClean: base.now - 6 * MIN, beforeMB: 1000, afterMB: 5000 };
  const r = run({ availMB: 4000, state });
  assert.equal(r.state.heldChecked, state.lastClean);
  assert.equal(r.state.backoffUntil, undefined);
});

test('reminders: at most once per session every 15 minutes', () => {
  const a = allowReminder({}, 's1', base.now);
  assert.ok(a.allowed);
  assert.equal(allowReminder(a.state, 's1', base.now + 5 * MIN).allowed, false);
  assert.ok(allowReminder(a.state, 's2', base.now + 5 * MIN).allowed);
  assert.ok(allowReminder(a.state, 's1', base.now + 16 * MIN).allowed);
});

test('what counts as heavy', () => {
  assert.ok(isHeavy('Workflow'));
  assert.ok(isHeavy('mcp__resource-care__start_process'));
  assert.ok(isHeavy('Bash', { command: 'sleep 1', run_in_background: true }));
  assert.ok(isHeavy('Bash', { command: '"/c/Program Files/Blender Foundation/blender.exe" -b x' }));
  assert.ok(isHeavy('PowerShell', { command: 'npm run build' }));
  assert.ok(isHeavy('Bash', { command: 'cd work && timeout 600 "/c/Program Files/Blender Foundation/Blender 5.2/blender.exe" -b -P x.py' }));
  assert.ok(isHeavy('Bash', { command: 'for n in a b; do ffmpeg -i $n.mp4 out.mp4; done' }));
  assert.ok(isHeavy('Bash', { command: 'OMP_NUM_THREADS=2 ./.venv/Scripts/python train.py' }));
  assert.ok(!isHeavy('Bash', { command: 'git status' }));
  assert.ok(!isHeavy('Bash', { command: 'which blender ffmpeg node' }));
  assert.ok(!isHeavy('Bash', { command: 'grep -n ffmpeg src/x.py | head' }));
  assert.ok(!isHeavy('PowerShell', { command: 'Get-Process blender,python' }));
  assert.ok(!isHeavy('Read', { file_path: 'blender.txt' }));
});

test('out-of-memory failure: measure idle memory, or explain if a clean just ran', () => {
  const r = run({ event: 'PostToolUseFailure', toolName: 'Bash', error: 'Exit code 1\nMemoryError' });
  assert.deepEqual([r.action, r.kind], ['check', 'after-oom']);
  const again = run({ event: 'PostToolUseFailure', toolName: 'Bash', error: 'std::bad_alloc', state: { lastClean: base.now - MIN } });
  assert.deepEqual([again.action, again.kind], ['remind', 'oom-recent']);
  assert.equal(run({ event: 'PostToolUseFailure', toolName: 'Bash', error: 'Exit code 1\nNot found' }).action, 'none');
});

test('GPU memory errors are not system RAM', () => {
  assert.ok(!isMemoryError('RuntimeError: CUDA out of memory'));
  assert.ok(!isMemoryError('NVIDIA Cg C9008 out of memory'));
  assert.ok(isMemoryError('JavaScript heap out of memory'));
  assert.ok(isMemoryError('The paging file is too small for this operation'));
});

test('messages say what happened', () => {
  assert.match(describe('no-gain', { beforeMB: 1900, afterMB: 800, totalMB: 16000 }), /in active use/);
  assert.match(describe('critical-active', { availMB: 700, totalMB: 16000, idle: { idleMB: 200, activeMB: 9000 } }), /would not help/);
  assert.match(describe('before-job', { beforeMB: 2000, afterMB: 6000, totalMB: 16000, idle: { idleMB: 3000, topIdle: ['claude 1.2 GB'] } }), /idle processes/);
});

test('steady memory writes no state', () => {
  const r = run({});
  assert.equal(r.state, base.state);
});
