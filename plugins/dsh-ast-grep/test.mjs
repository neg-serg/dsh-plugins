#!/usr/bin/env node
/**
 * dsh-ast-grep functional tests with real ast-grep binary through a real-spawn
 * subprocess bridge (collect-mode stdio + scrubbed env) and a confine wrapper.
 * Verifies search/rewrite work, -- separator prevents option injection via path,
 * and sandbox.confine is called with the session sandbox policy before spawning.
 */
import { spawn as cpSpawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, inject } from "./lib/index.js";

let pass = 0;
let fail = 0;
const ok = (cond, label) => {
  if (cond) { pass += 1; console.log("  ✅ " + label); }
  else { fail += 1; console.log("  ❌ " + label); }
};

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
let currentMode = 'workspace-write';

const ctx = {
  tools: { register: (t) => { ctx.tool = t; } },
  subprocess: {
    spawn(spec) {
      const maxOut = typeof spec.stdio.stdout === 'object' ? spec.stdio.stdout.maxBytes : 1024 * 1024;
      const maxErr = typeof spec.stdio.stderr === 'object' ? spec.stdio.stderr.maxBytes : 65536;
      const child = cpSpawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...scrubEnv(), ...(spec.env || {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      children.push(child);
      const outChunks = [];
      const errChunks = [];
      let outLen = 0;
      let errLen = 0;
      child.stdout.on('data', (d) => { if (outLen < maxOut) { outChunks.push(d); outLen += d.length; } });
      child.stderr.on('data', (d) => { if (errLen < maxErr) { errChunks.push(d); errLen += d.length; } });
      child.stdin?.end();
      let settled = false;
      const done = new Promise((resolve, reject) => {
        child.once('error', (err) => { if (!settled) { settled = true; reject(err); } });
        child.once('exit', (exitCode, signal) => { if (!settled) { settled = true; resolve({ exitCode, signal }); } });
      });
      return {
        done,
        terminate() { try { child.kill('SIGKILL'); } catch {} },
        collected: {
          stdout: { readFrom: () => ({ text: Buffer.concat(outChunks).toString('utf8') }) },
          stderr: { readFrom: () => ({ text: Buffer.concat(errChunks).toString('utf8') }) },
        },
      };
    },
  },
  sandbox: {
    confine: async (argv, policy) => {
      confineCalls.push({ argv: Array.from(argv), policy: { ...policy } });
      return { argv: ['/usr/bin/env', 'SG_CONFINED=1', ...argv], enforcement: 'full' };
    },
  },
  sandboxPolicy: { resolve: () => ({ mode: currentMode, workspaceRoot: ws }) },
  get(name) { return this[name]; },
};

const ws = mkdtempSync(join(tmpdir(), 'ast-grep-test-'));
ctx.sandboxPolicy.resolve = () => ({ mode: currentMode, workspaceRoot: ws });
apply(ctx);

ok(inject.includes('subprocess'), 'plugin injects subprocess service');

try {
  const src = join(ws, 'sample.js');
  writeFileSync(src, 'console.log(1)\nconsole.log(2)\n');
  const exec = { agent: { session: { id: 's1', header: { cwd: ws } } } };

  const s1 = await ctx.tool.execute({ op: 'search', pattern: 'console.log($X)', lang: 'javascript', path: ws }, exec);
  ok(s1.ok === true && s1.count === 2, `real ast-grep search finds matches (count=${s1.count})`);
  ok(confineCalls.length >= 1 && confineCalls[0].policy.mode === 'workspace-write', 'ast-grep spawned via sandbox.confine under session policy');

  const p1 = await ctx.tool.execute({ op: 'rewrite', pattern: 'console.log($X)', rewrite: 'logger.log($X)', lang: 'javascript', path: ws, apply: false }, exec);
  ok(p1.ok === true && p1.preview === true && readFileSync(src, 'utf8').includes('console.log(1)'), 'apply:false preview does not modify files');

  const w1 = await ctx.tool.execute({ op: 'rewrite', pattern: 'console.log($X)', rewrite: 'logger.log($X)', lang: 'javascript', path: ws }, exec);
  ok(w1.ok === true && readFileSync(src, 'utf8').includes('logger.log(1)'), 'rewrite applies through confined subprocess inside workspace');

  // Option-like path must be behind '--' in argv handed to sandbox/spawn.
  confineCalls.length = 0;
  await ctx.tool.execute({ op: 'search', pattern: 'console.log($X)', path: '--help' }, exec);
  const rawArgs = confineCalls[0]?.argv || [];
  const dashIdx = rawArgs.indexOf('--');
  ok(dashIdx >= 0 && rawArgs[dashIdx + 1] === '--help', '-- separator is placed right before a leading-dash path');
  ok(!rawArgs.includes('--json') || rawArgs.indexOf('--json') < dashIdx, 'flags stay before -- separator');
} catch (e) {
  ok(false, 'unexpected error: ' + String(e?.stack || e));
} finally {
  for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
  rmSync(ws, { recursive: true, force: true });
}

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail === 0 ? 0 : 1);
