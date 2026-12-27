#!/usr/bin/env node
/**
 * dsh-eval functional tests.
 *
 * Uses a real child_process bridge implementing the ctx.subprocess handle
 * contract with harness-style env scrubbing, and a fake ctx.sandbox.confine
 * wrapper so tests verify BOTH the confine call contract and real kernel I/O:
 *   - vanished session cwd falls back cleanly and spawn failure rejects cleanly;
 *   - kernels run through confined argv (not raw argv) and scrubbed env (no API key);
 *   - changing sandbox policy restarts the kernel (namespace does not leak modes);
 *   - a timed-out cell terminates the kernel process and resets namespace.
 */
import { spawn as cpSpawn } from 'node:child_process';
import { apply } from "./lib/index.js";

let pass = 0;
let fail = 0;
const ok = (cond, label) => {
  if (cond) {
    pass += 1;
    console.log("  ✅ " + label);
  } else {
    fail += 1;
    console.log("  ❌ " + label);
  }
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

function makeSubprocessBridge() {
  const children = [];
  return {
    children,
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
        waitForExit() { return done.then(() => true, () => true); },
        collected: {},
      };
    },
  };
}

const bridge = makeSubprocessBridge();
const confineCalls = [];
let currentMode = "workspace-write";

const ctx = {
  tools: { register: (t) => { ctx.registered = t; } },
  effect: (fn) => { const cleanup = fn(); if (typeof cleanup === "function") ctx.cleanups.push(cleanup); },
  cleanups: [],
  subprocess: bridge,
  sandbox: {
    confine: async (argv, policy) => {
      confineCalls.push({ argv: Array.from(argv), policy: { ...policy } });
      // Wrapper argv must be the one actually spawned (env marker visible inside kernel).
      return { argv: ["/usr/bin/env", "EVAL_CONFINED=1", ...argv], enforcement: "full" };
    },
  },
  sandboxPolicy: {
    resolve: () => ({ mode: currentMode, workspaceRoot: "/tmp" }),
  },
  get(name) { return this[name]; },
};
apply(ctx);
const registered = ctx.registered;

ok(registered?.name === "eval", "tool registered as 'eval'");
ok(typeof registered?.execute === "function", "execute present");

const run = (id, code, cwd = "/tmp", timeout = 15000, extra = {}) =>
  registered.execute(
    { code, timeout, ...extra },
    { agent: { session: { id, header: { cwd } } }, callId: "t-" + id },
  );

const missingCwd = "/tmp/dsh-eval-missing-cwd-" + process.pid + "-" + Date.now();
const oldKey = process.env.DEEPSEEK_API_KEY;

try {
  const r = await run("missing-cwd", "print(6 * 7)", missingCwd);
  ok(r.ok === true, "kernel starts when the session cwd no longer exists");
  ok(String(r.stdout).includes("42"), "kernel executes in the fallback cwd");

  process.env.DEEPSEEK_API_KEY = "sk-test-secret-should-not-leak-123456789";
  const envRes = await run("missing-cwd", "import os\nprint('ABSENT' if os.environ.get('DEEPSEEK_API_KEY') is None else 'LEAKED')");
  ok(String(envRes.stdout).includes("ABSENT") && !String(envRes.stdout).includes("sk-test-secret"), "kernel env does not leak host DEEPSEEK_API_KEY");
  delete process.env.DEEPSEEK_API_KEY;

  const wrapped = await run("missing-cwd", "import os\nprint('WRAPPED=' + str(os.environ.get('EVAL_CONFINED')))");
  ok(String(wrapped.stdout).includes("WRAPPED=1"), "kernel is spawned via ctx.sandbox.confine argv wrapper");

  await run("missing-cwd", "state_marker = 12345");
  const beforeSwitchCount = confineCalls.length;
  currentMode = "read-only";
  const afterSwitch = await run("missing-cwd", "print('MARKER_PRESENT=' + str('state_marker' in globals()))");
  ok(confineCalls.length === beforeSwitchCount + 1 && confineCalls[confineCalls.length - 1].policy.mode === "read-only",
    "switching sandbox policy to read-only respawns kernel under new policy");
  ok(String(afterSwitch.stdout).includes("MARKER_PRESENT=False"), "namespace from older policy does not survive policy switch");
  currentMode = "workspace-write";

  // Timeout must terminate the kernel process and drop state.
  await run("timeout-kill", "t_marker = 999");
  const beforeTimeoutSpawns = bridge.children.length;
  let timeoutErr = "";
  try {
    await run("timeout-kill", "import time\ntime.sleep(20)", "/tmp", 300);
  } catch (e) {
    timeoutErr = String(e?.message || e);
  }
  ok(/timed out/.test(timeoutErr) && /namespace reset/.test(timeoutErr), "timed-out cell rejects with namespace-reset notice");
  await sleep(200);
  const timedOutChild = bridge.children[beforeTimeoutSpawns - 1];
  ok(timedOutChild !== undefined && (timedOutChild.exitCode !== null || timedOutChild.signalCode !== null),
    "timed-out kernel process itself is terminated, not left burning CPU");
  const afterTimeout = await run("timeout-kill", "print('T_PRESENT=' + str('t_marker' in globals()))");
  ok(afterTimeout.ok === true, "next call after timeout starts a fresh working kernel");
  ok(String(afterTimeout.stdout).includes("T_PRESENT=False"), "timed-out namespace was reset");

  const oldPath = process.env.PATH;
  process.env.PATH = "/nonexistent";
  let rejected = null;
  try {
    await run("missing-binary", "print(1)", "/tmp");
  } catch (e) {
    rejected = e;
  } finally {
    process.env.PATH = oldPath;
  }
  ok(rejected !== null, "failed spawn rejects the tool call");
  ok(/eval kernel failed|eval kernel exited/.test(String(rejected?.message)), "rejection names the kernel spawn/exit failure");

  const again = await run("after-failure", "print('alive')", "/tmp");
  ok(again.ok === true && String(again.stdout).includes("alive"), "plugin stays usable after a failed spawn");
} catch (e) {
  ok(false, "unexpected failure: " + String(e?.stack || e));
} finally {
  if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = oldKey;
  for (const cleanup of ctx.cleanups) cleanup();
  await sleep(100);
  for (const c of bridge.children) {
    if (c.exitCode === null && c.signalCode === null) {
      try { c.kill('SIGKILL'); } catch {}
    }
  }
}

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail === 0 ? 0 : 1);
