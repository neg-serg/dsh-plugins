#!/usr/bin/env node
/**
 * dsh-hashline tests: hash-anchored editing goes through ctx.fs with the session
 * sandbox policy and a version guard — never raw node:fs around policy. Checks
 * read-only denial, outside-workspace denial, mode preservation, stale-hash
 * refusal and optimistic version-race refusal.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, statSync, chmodSync, renameSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, resolve } from 'node:path';
import { apply, inject } from "./lib/index.js";

let pass = 0;
let fail = 0;
const ok = (cond, label) => {
  if (cond) { pass += 1; console.log("  ✅ " + label); }
  else { fail += 1; console.log("  ❌ " + label); }
};

const sha1 = (s) => createHash('sha1').update(s).digest('hex');

function makeFakeFs(workspaceRoot) {
  const writePolicies = [];
  let beforeWriteHook = null;
  return {
    writePolicies,
    setHook(fn) { beforeWriteHook = fn; },
    async resolve(p) { return { abs: resolve(p), displayPath: p }; },
    async stat(target) {
      try {
        const st = statSync(target.abs);
        if (!st.isFile()) return undefined;
        return { version: sha1(readFileSync(target.abs, 'utf8')) };
      } catch { return undefined; }
    },
    async readText(target) { return readFileSync(target.abs, 'utf8'); },
    async writeText(target, content, expected, signal, policy) {
      writePolicies.push(policy);
      const pol = policy || { mode: 'read-only', workspaceRoot };
      if (pol.mode === 'read-only') throw new Error('FS_SANDBOX_DENIED: read-only mode');
      const abs = resolve(target.abs);
      if (pol.mode === 'workspace-write') {
        const rel = relative(pol.workspaceRoot, abs);
        if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('FS_SANDBOX_DENIED: outside workspace');
      }
      if (beforeWriteHook) beforeWriteHook(abs);
      if (expected?.kind === 'replaceIfVersion') {
        const current = sha1(readFileSync(abs, 'utf8'));
        if (current !== expected.version) throw new Error('FS_STALE_VERSION: file changed concurrently');
      }
      const st = statSync(abs);
      const tmp = abs + '.tmp-test';
      writeFileSync(tmp, content, 'utf8');
      chmodSync(tmp, st.mode & 0o777);
      renameSync(tmp, abs);
      return { version: sha1(content), before: '', operation: 'update' };
    },
  };
}

ok(inject.includes('tools') && inject.includes('fs'), 'plugin injects tools and fs services');

const root = mkdtempSync(join(tmpdir(), 'hashline-test-'));
const ws = join(root, 'ws');
const outDir = join(root, 'outside');
mkdirSync(ws);
mkdirSync(outDir);

let policyMode = 'workspace-write';
const fakeFs = makeFakeFs(ws);
const tools = new Map();
const ctx = {
  tools: { register: (t) => tools.set(t.name, t) },
  fs: fakeFs,
  sandboxPolicy: { resolve: () => ({ mode: policyMode, workspaceRoot: ws }) },
  get(name) { return this[name]; },
};
apply(ctx);
const readT = tools.get('read_hashline');
const editT = tools.get('hashline_edit');
const execFor = { agent: { session: { id: 's1', header: { cwd: ws } } } };

const parseFirstAnchor = (text) => {
  const line = text.split('\n')[0];
  const m = /^1#([A-Z]{2})\|/.exec(line);
  return m && m[1];
};

try {
  // 1. Roundtrip inside workspace preserves 0600 mode
  const f1 = join(ws, 'a.txt');
  writeFileSync(f1, 'alpha\nbeta\ngamma\n');
  chmodSync(f1, 0o600);
  const tagged = await readT.execute({ path: 'a.txt' }, execFor);
  const h = parseFirstAnchor(tagged);
  ok(typeof h === 'string' && h.length === 2, 'read_hashline returns 2-char line anchors');
  const res = await editT.execute({ path: 'a.txt', ops: [{ kind: 'replace', line: 1, hash: h, text: 'ALPHA' }] }, execFor);
  ok(res.ok === true && res.changedLines === 1 && readFileSync(f1, 'utf8').startsWith('ALPHA\n'), 'hash-anchored edit applies inside workspace');
  ok((statSync(f1).mode & 0o777) === 0o600, 'edit preserves existing 0600 file mode');

  // 2. read-only policy refuses write and file stays untouched
  policyMode = 'read-only';
  let roErr = '';
  try {
    await editT.execute({ path: 'a.txt', ops: [{ kind: 'replace', line: 1, text: 'HACKED' }] }, execFor);
  } catch (e) { roErr = String(e.message); }
  ok(roErr.includes('FS_SANDBOX_DENIED') && readFileSync(f1, 'utf8').startsWith('ALPHA\n'), 'read-only policy blocks hashline_edit and leaves file unchanged');
  ok(fakeFs.writePolicies[fakeFs.writePolicies.length - 1]?.mode === 'read-only', 'session policy object is passed into ctx.fs.writeText');
  policyMode = 'workspace-write';

  // 3. Outside workspace paths (absolute and ../ traversal) are fenced
  const outFile = join(outDir, 'secret.txt');
  writeFileSync(outFile, 'DO NOT TOUCH\n');
  let absErr = '';
  try {
    await editT.execute({ path: outFile, ops: [{ kind: 'replace', line: 1, text: 'PWNED' }] }, execFor);
  } catch (e) { absErr = String(e.message); }
  let relErr = '';
  try {
    await editT.execute({ path: '../outside/secret.txt', ops: [{ kind: 'replace', line: 1, text: 'PWNED' }] }, execFor);
  } catch (e) { relErr = String(e.message); }
  ok(absErr.includes('FS_SANDBOX_DENIED') && relErr.includes('FS_SANDBOX_DENIED'), 'writes outside workspace via absolute path or ../ are refused');
  ok(readFileSync(outFile, 'utf8') === 'DO NOT TOUCH\n', 'outside file content is untouched');

  // 4. Stale hash refuses without modifying
  let staleErr = '';
  try {
    await editT.execute({ path: 'a.txt', ops: [{ kind: 'replace', line: 1, hash: 'ZZ', text: 'STALE' }] }, execFor);
  } catch (e) { staleErr = String(e.message); }
  ok(staleErr.includes('stale reference') && readFileSync(f1, 'utf8').startsWith('ALPHA\n'), 'stale hash refuses edit without writing');

  // 5. Version guard catches a concurrent write between stat and writeText
  fakeFs.setHook((abs) => {
    if (abs === f1) {
      fakeFs.setHook(null);
      writeFileSync(f1, 'CONCURRENT WRITE\n');
    }
  });
  let verErr = '';
  try {
    await editT.execute({ path: 'a.txt', ops: [{ kind: 'replace', line: 1, text: 'OUR LINE' }] }, execFor);
  } catch (e) { verErr = String(e.message); }
  ok(verErr.includes('FS_STALE_VERSION') && readFileSync(f1, 'utf8') === 'CONCURRENT WRITE\n', 'version guard rejects concurrent modification instead of clobbering');
} catch (e) {
  ok(false, 'unexpected error: ' + String(e?.stack || e));
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail === 0 ? 0 : 1);
