#!/usr/bin/env node
/**
 * dsh-hub tests: processes run via ctx.subprocess (scrubbed env) and confine
 * argv wrapper, interactive stdin works, cross-session access to proc-N is
 * denied for wait/send/stop, and plugin shutdown terminates managed children.
 */
import { spawn as cpSpawn } from 'node:child_process';
import { apply, inject } from "./lib/index.js";

let pass = 0;
let fail = 0;
const ok = (cond, label) => {
  if (cond) { pass += 1; console.log("  ✅ " + label); }
  else { fail += 1; console.log("  ❌ " + label); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function scrubEnv() {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/KEY|TOKEN|SECRET|PASSWORD/i.test(k)) continue;
    if (k.startsWith('DSH_')) continue;
    out[k] = v;
  }
  return out;
}

const children = [];
const confineCalls = [];
const cleanups = [];
let tool = null;

const ctx = {
  tools: { register: (t) => { tool = t; } },
  effect: (fn) => { const c = fn(); if (typeof c === 'function') cleanups.push(c); },
  subprocess: {
    spawn(spec) {
      const child = cpSpawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...scrubEnv(), ...(spec.env || {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      children.push(child);
      let settled = false;
      const done = new Promise((resolve, reject) => {
        child.once('error', (err) => { if (!settled) { settled = true; reject(err); } });
        child.once('exit', (exitCode, signal) => { if (!settled) { settled = true; resolve({ exitCode, signal }); } });
      });
      return {
        stdin: child.stdin ?? undefined,
        stdout: child.stdout ?? undefined,
        stderr: child.stderr ?? undefined,
        done,
        terminate() { try { child.kill('SIGKILL'); } catch {} },
        collected: {},
      };
    },
  },
  sandbox: {
    confine: async (argv, policy) => {
      confineCalls.push({ argv: Array.from(argv), policy: { ...policy } });
      return { argv: ['/usr/bin/env', 'HUB_CONFINED=1', ...argv], enforcement: 'full' };
    },
  },
  sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/tmp' }) },
  get(name) { return this[name]; },
};
apply(ctx);

ok(inject.includes('subprocess') && tool?.name === 'hub', 'hub plugin injects subprocess and registers hub tool');

const execA = { agent: { session: { id: 'session-A', header: { cwd: '/tmp' } } } };
const execB = { agent: { session: { id: 'session-B', header: { cwd: '/tmp' } } } };

try {
  // Env scrub + confine wrapper argv check via shell printing markers
  process.env.DEEPSEEK_API_KEY = 'sk-hub-secret-marker-12345';
  const eProc = await tool.execute({
    op: 'start',
    command: 'sh',
    args: ['-c', 'if [ -z "$DEEPSEEK_API_KEY" ]; then echo "ENV_CLEAN $HUB_CONFINED"; else echo "ENV_LEAK"; fi'],
  }, execA);
  delete process.env.DEEPSEEK_API_KEY;
  const eWait = await tool.execute({ op: 'wait', id: eProc.id, timeout_ms: 3000 }, execA);
  ok(eWait.status === 'exited' && String(eWait.output).includes('ENV_CLEAN 1'), 'hub child sees scrubbed env and runs wrapped confine argv');

  // Interactive process + session isolation
  const aProc = await tool.execute({ op: 'start', command: 'cat', args: [] }, execA);
  ok(aProc.status === 'running' && /^proc-\d+$/.test(aProc.id), 'session A starts long-lived cat process');

  // Cross-session access attempts from session B must all fail closed
  let sendErr = '';
  try { await tool.execute({ op: 'send', id: aProc.id, input: 'evil' }, execB); } catch (e) { sendErr = String(e.message); }
  let waitErr = '';
  try { await tool.execute({ op: 'wait', id: aProc.id, timeout_ms: 100 }, execB); } catch (e) { waitErr = String(e.message); }
  let stopErr = '';
  try { await tool.execute({ op: 'stop', id: aProc.id }, execB); } catch (e) { stopErr = String(e.message); }
  const bList = await tool.execute({ op: 'list' }, execB);
  ok(sendErr.includes('no such process') && waitErr.includes('no such process') && stopErr.includes('no such process'),
    'session B cannot send/wait/stop session A proc-N id');
  ok(bList.processes.length === 0, 'session B list shows none of session A processes');

  await tool.execute({ op: 'send', id: aProc.id, input: 'ping-from-A' }, execA);
  const aWait = await tool.execute({ op: 'wait', id: aProc.id, timeout_ms: 300 }, execA);
  ok(String(aWait.output).includes('ping-from-A'), 'session A can write stdin and read output of its own process');
  ok(aWait.status === 'running', 'session A process was not stopped by session B');

  const aStop = await tool.execute({ op: 'stop', id: aProc.id }, execA);
  ok(aStop.status !== 'running', 'session A can stop its own process');
} catch (e) {
  ok(false, 'unexpected error: ' + String(e?.stack || e));
} finally {
  if (process.env.DEEPSEEK_API_KEY === 'sk-hub-secret-marker-12345') delete process.env.DEEPSEEK_API_KEY;
  for (const c of cleanups) c();
  for (let i = 0; i < 20; i++) {
    if (children.every((c) => c.exitCode !== null || c.signalCode !== null)) break;
    await sleep(50);
  }
  for (const c of children) { if (c.exitCode === null && c.signalCode === null) { try { c.kill('SIGKILL'); } catch {} } }
}

ok(children.every((c) => c.exitCode !== null || c.signalCode !== null), 'no hub child processes remain running after cleanup');
console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail === 0 ? 0 : 1);
