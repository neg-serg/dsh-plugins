#!/usr/bin/env node
/**
 * dsh-eval functional test.
 *
 * The crash this guards against: a session outlives its cwd (the checkout was
 * moved while the TUI stayed open). spawn(..., { cwd }) then fails with ENOENT
 * naming the interpreter, and without an 'error' listener that event kills the
 * whole TUI. The kernel must fall back to an existing directory, and a failed
 * spawn must reject the tool call instead of taking the process down.
 */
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

let registered = null;
const cleanups = [];
apply({
  tools: { register: (t) => { registered = t; } },
  effect: (fn) => { const cleanup = fn(); if (typeof cleanup === "function") cleanups.push(cleanup); },
});

ok(registered?.name === "eval", "tool registered as 'eval'");
ok(typeof registered?.execute === "function", "execute present");

const run = (id, code, cwd) =>
  registered.execute(
    { code, timeout: 15000 },
    { agent: { session: { id, header: { cwd } } } },
  );

const missingCwd = "/tmp/dsh-eval-missing-cwd-" + process.pid + "-" + Date.now();

try {
  const r = await run("missing-cwd", "print(6 * 7)", missingCwd);
  ok(r.ok === true, "kernel starts when the session cwd no longer exists");
  ok(String(r.stdout).includes("42"), "kernel executes in the fallback cwd");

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
  ok(/eval kernel failed/.test(String(rejected?.message)), "rejection names the kernel spawn failure");

  const again = await run("after-failure", "print('alive')", "/tmp");
  ok(again.ok === true && String(again.stdout).includes("alive"), "plugin stays usable after a failed spawn");
} catch (e) {
  ok(false, "unexpected failure: " + String(e?.stack || e));
} finally {
  for (const cleanup of cleanups) cleanup();
}

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail === 0 ? 0 : 1);
