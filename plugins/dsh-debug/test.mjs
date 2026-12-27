#!/usr/bin/env node
/**
 * dsh-debug tests: dangerous DAP actions (launch/attach/evaluate/custom_request)
 * require ctx.approval outcome 'allowed-once' BEFORE any adapter spawn or DAP
 * request; read-only actions run without approval; adapter process spawns via
 * ctx.sandbox.confine and ctx.subprocess (including socket-mode stdio rules).
 */
import { PassThrough } from 'node:stream';
import { apply, inject, spawnAdapterProcess } from "./lib/index.js";

let pass = 0;
let fail = 0;
const ok = (cond, label) => {
  if (cond) { pass += 1; console.log("  ✅ " + label); }
  else { fail += 1; console.log("  ❌ " + label); }
};

let approvalOutcome = 'allowed-once';
const approvalRequests = [];
const spawnSpecs = [];
const confineCalls = [];

function fakeHandle() {
  let settle;
  const done = new Promise((resolve) => { settle = resolve; });
  return {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    done,
    terminate() { settle({ exitCode: 0, signal: null }); },
    collected: {},
  };
}

const ctx = {
  tools: { register: (t) => { ctx.tool = t; } },
  effect: (fn) => { fn(); },
  approval: {
    request: async (req) => {
      approvalRequests.push(req);
      return approvalOutcome;
    },
  },
  subprocess: {
    resolveExecutable: async (c) => c,
    spawn: (spec) => {
      spawnSpecs.push(spec);
      return fakeHandle();
    },
  },
  sandbox: {
    confine: async (argv, policy) => {
      confineCalls.push({ argv: Array.from(argv), policy: { ...policy } });
      return { argv: ['/runner', ...argv], enforcement: 'full' };
    },
  },
  sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/tmp' }) },
  get(name) { return this[name]; },
};
apply(ctx);

ok(inject.includes('subprocess'), 'debug plugin injects subprocess service');
ok(ctx.tool?.name === 'debug', 'debug tool registered');

const execAgent = { agent: { session: { id: 's-dbg', header: { cwd: '/tmp' } } }, callId: 'call-1' };

try {
  // Read-only action runs without approval service being called
  const s0 = await ctx.tool.execute({ action: 'sessions' }, execAgent);
  ok(Array.isArray(s0.sessions) && approvalRequests.length === 0, 'read-only action sessions runs without an approval prompt');

  // launch rejected -> never spawns adapter
  approvalOutcome = 'rejected';
  let r1 = '';
  try { await ctx.tool.execute({ action: 'launch', program: '/bin/sh' }, execAgent); } catch (e) { r1 = String(e.message); }
  ok(r1.includes('not approved') && spawnSpecs.length === 0, 'launch with rejected approval never spawns adapter');

  approvalOutcome = 'unavailable';
  let r2 = '';
  try { await ctx.tool.execute({ action: 'attach', pid: 1234 }, execAgent); } catch (e) { r2 = String(e.message); }
  ok(r2.includes('not approved') && spawnSpecs.length === 0, 'attach with unavailable approval fails closed without spawning');

  // Approved launch reaches program validation (no silent bypass of approval gate)
  approvalOutcome = 'allowed-once';
  const beforeApproved = approvalRequests.length;
  let r3 = '';
  try {
    await ctx.tool.execute({ action: 'launch', program: '/tmp/definitely-missing-debuggee-' + process.pid }, execAgent);
  } catch (e) { r3 = String(e.message); }
  const lastReq = approvalRequests[approvalRequests.length - 1] || {};
  ok(approvalRequests.length === beforeApproved + 1 && lastReq.toolName === 'debug' && lastReq.callId === 'call-1',
    'approval request carries agent, toolName debug and callId');
  ok(r3.includes('program does not exist'), 'approved launch proceeds into the real action path');

  // evaluate also gated by approval
  approvalOutcome = 'rejected';
  let r4 = '';
  try { await ctx.tool.execute({ action: 'evaluate', expression: '1+1' }, execAgent); } catch (e) { r4 = String(e.message); }
  ok(r4.includes('not approved'), 'evaluate action is also approval-gated');

  // Direct adapter spawn confinement + stdio contract (pipe stdout in both stdio and socket modes)
  confineCalls.length = 0;
  spawnSpecs.length = 0;
  await spawnAdapterProcess(ctx, 'my-adapter', ['--stdio'], undefined, '/tmp', { mode: 'workspace-write', workspaceRoot: '/tmp' });
  ok(confineCalls.length === 1 && spawnSpecs[0].argv[0] === '/runner' && spawnSpecs[0].argv.includes('my-adapter'),
    'stdio adapter argv comes from sandbox.confine wrapper');
  ok(spawnSpecs[0].stdio.stdin === 'pipe' && spawnSpecs[0].stdio.stdout === 'pipe', 'stdio adapter uses pipe stdin/stdout');

  confineCalls.length = 0;
  spawnSpecs.length = 0;
  await spawnAdapterProcess(ctx, 'js-debug', ['8123'], 8123, '/tmp', { mode: 'workspace-write', workspaceRoot: '/tmp' });
  ok(spawnSpecs[0].stdio.stdin === 'ignore' && spawnSpecs[0].stdio.stdout === 'pipe', 'socket adapter ignores stdin but keeps drained pipe stdout');

  // Full-access session still spawns through ctx.subprocess (scrubbed env seam) without confine
  confineCalls.length = 0;
  spawnSpecs.length = 0;
  await spawnAdapterProcess(ctx, 'my-adapter', [], undefined, '/tmp', { mode: 'danger-full-access', workspaceRoot: '/tmp' });
  ok(confineCalls.length === 0 && spawnSpecs.length === 1, 'danger-full-access skips confine but keeps managed subprocess seam');
} catch (e) {
  ok(false, 'unexpected error: ' + String(e?.stack || e));
}

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail === 0 ? 0 : 1);
