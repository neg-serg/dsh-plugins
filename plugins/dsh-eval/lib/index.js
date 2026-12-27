/**
 * dsh-eval: persistent code kernels (Python / Bun). State survives across calls
 * and subagents; reset clears it; a crashed kernel is restarted with a clean
 * namespace and an explicit notice.
 *
 * Ported from omp's eval tool (plan: docs/howto/agent-deferred.md §2). v1:
 * serial cells only (no parallel(thunks)); line-delimited JSON protocol to the
 * kernel process. Kernels run via ctx.sandbox.confine under the session file
 * policy and ctx.subprocess (scrubbed env); a policy change restarts the kernel;
 * a timed-out cell terminates the kernel and resets its namespace.
 */

import { existsSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'dsh-eval'
export const inject = ['tools', 'subprocess']

const NL = String.fromCharCode(10)
const KERNELS = new Map() // sessionId -> { handle, type, cwd, policyKey, sid, pending, buf, nextId }

function kernelScript(file) {
  return fileURLToPath(new URL(file, import.meta.url))
}

function resolveBun() {
  const home = process.env.HOME || ''
  const candidates = [
    home + '/.bun/bin/bun',
    home + '/.cache/.bun/bin/bun',
    '/run/current-system/sw/bin/bun',
    '/usr/local/bin/bun',
  ]
  for (const p of candidates) {
    try {
      if (existsSync(p)) return p
    } catch (e) { /* keep probing */ }
  }
  return 'bun' // rely on PATH
}

function isDir(path) {
  if (typeof path !== 'string' || path.length === 0) return false
  try {
    return statSync(path).isDirectory()
  } catch (e) {
    return false
  }
}

// The session header can outlive its directory (the checkout was moved or
// deleted while the session stayed open). Spawn with a missing cwd fails with
// ENOENT, so fall back to a directory that still exists.
function fallbackCwd() {
  const home = process.env.HOME
  if (isDir(home)) return home
  try {
    const cwd = process.cwd()
    if (isDir(cwd)) return cwd
  } catch (e) { /* the process cwd itself may be gone */ }
  return '/tmp'
}

function resolveCwd(cwd) {
  return isDir(cwd) ? cwd : fallbackCwd()
}

function sessionCwd(exec) {
  const header = exec?.agent?.session?.header
  return resolveCwd(header && header.cwd)
}

function sessionId(exec) {
  return exec?.agent?.session?.id || 'default'
}

function sandboxPolicyFor(ctx, exec) {
  const sp = ctx.get?.('sandboxPolicy') ?? ctx.sandboxPolicy
  if (sp && typeof sp.resolve === 'function') {
    return sp.resolve(exec?.agent ? { session: exec.agent.session } : {})
  }
  return { mode: 'workspace-write', workspaceRoot: sessionCwd(exec) }
}

function policyKeyOf(policy) {
  return JSON.stringify([policy.mode, policy.workspaceRoot, policy.sessionId || null])
}

async function spawnKernel(ctx, type, cwd, policy, signal) {
  const safeCwd = resolveCwd(cwd)
  let bin = type === 'python' ? 'python3' : resolveBun()
  if (typeof ctx.subprocess.resolveExecutable === 'function') {
    try { bin = await ctx.subprocess.resolveExecutable(bin) } catch (e) { /* provider PATH lookup fallback */ }
  }
  const script = type === 'python' ? kernelScript('kernel.py') : kernelScript('kernel.js')
  const baseArgv = type === 'python' ? [bin, script] : [bin, 'run', script]
  let argv = baseArgv
  if (policy.mode !== 'danger-full-access') {
    const sandbox = ctx.get?.('sandbox') ?? ctx.sandbox
    if (!sandbox || typeof sandbox.confine !== 'function') {
      throw new Error('eval: sandbox service unavailable for confined mode "' + policy.mode + '"')
    }
    const confined = await sandbox.confine(baseArgv, { ...policy, mode: policy.mode }, signal)
    argv = confined.argv
  }
  const handle = ctx.subprocess.spawn({
    argv,
    cwd: safeCwd,
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    graceMs: 3000,
    signal,
  })
  // Drain stderr so a verbose child never blocks on a full pipe buffer.
  if (handle.stderr) handle.stderr.resume()
  return handle
}

function failPending(k, err) {
  k.pending.forEach(function (p) { p.reject(err) })
  k.pending.clear()
}

function killKernel(sid) {
  const k = KERNELS.get(sid)
  if (!k) return
  KERNELS.delete(sid)
  try { k.handle.stdin?.end() } catch (e) { /* ignore */ }
  try { k.handle.terminate() } catch (e) { /* ignore */ }
  failPending(k, new Error('eval: kernel terminated (state reset)'))
}

function drain(k) {
  let idx = k.buf.indexOf(NL)
  while (idx >= 0) {
    const line = k.buf.slice(0, idx).trim()
    k.buf = k.buf.slice(idx + 1)
    if (line) {
      let msg = null
      try { msg = JSON.parse(line) } catch (e) { msg = null }
      if (msg && msg.id !== undefined) {
        const p = k.pending.get(msg.id)
        if (p) {
          k.pending.delete(msg.id)
          p.resolve(msg)
        }
      }
    }
    idx = k.buf.indexOf(NL)
  }
}

async function ensureKernel(ctx, type, cwd, sid, policy, signal) {
  const key = policyKeyOf(policy)
  let k = KERNELS.get(sid)
  if (k && (k.type !== type || k.policyKey !== key)) {
    killKernel(sid)
    k = null
  }
  if (!k) {
    const handle = await spawnKernel(ctx, type, cwd, policy, signal)
    k = { sid, handle, type, cwd, policyKey: key, pending: new Map(), buf: '', nextId: 0 }
    handle.stdout.on('data', function (d) {
      k.buf += String(d)
      drain(k)
    })
    if (handle.stdin) {
      // EPIPE on a kernel that died between calls is reported via handle.done;
      // an unhandled 'error' on stdin would crash the host process.
      handle.stdin.on('error', function () { /* handled by pending rejection */ })
    }
    handle.done.then(
      function () {
        failPending(k, new Error('eval kernel exited (state lost); next call restarts it'))
        if (KERNELS.get(sid) === k) KERNELS.delete(sid)
      },
      function (err) {
        const e = new Error('eval kernel failed: ' + String((err && err.message) || err))
        failPending(k, e)
        if (KERNELS.get(sid) === k) KERNELS.delete(sid)
      },
    )
    KERNELS.set(sid, k)
  }
  return k
}

function runCode(k, code, reset, timeoutMs) {
  k.nextId += 1
  const id = k.nextId
  const payload = JSON.stringify({ id: id, code: String(code || ''), reset: !!reset })
  const self = k
  return new Promise(function (resolve, reject) {
    const timer = setTimeout(function () {
      if (self.pending.has(id)) {
        self.pending.delete(id)
        // Terminate the managed range so a hung loop never survives outside the
        // sandbox/cgroup, and drop the kernel so next call starts a clean one.
        try { self.handle.terminate() } catch (e) { /* ignore */ }
        failPending(self, new Error('eval: kernel timed out and was terminated; namespace reset'))
        if (KERNELS.get(self.sid) === self) KERNELS.delete(self.sid)
        reject(new Error('eval: kernel timed out after ' + timeoutMs + 'ms (kernel terminated; namespace reset)'))
      }
    }, timeoutMs)
    self.pending.set(id, {
      resolve: function (m) { clearTimeout(timer); resolve(m) },
      reject: function (e) { clearTimeout(timer); reject(e) },
    })
    try {
      self.handle.stdin.write(payload + NL)
    } catch (e) {
      self.pending.delete(id)
      clearTimeout(timer)
      reject(new Error('eval: kernel not writable (crashed?)'))
    }
  })
}

function evalTool(ctx) {
  return defineTool({
    name: 'eval',
    description: 'Run code in a persistent kernel under the session file-sandbox policy. State survives ' +
      'across calls in the same sandbox policy; switching sandbox mode restarts the kernel cleanly. ' +
      'Use reset to clear the namespace. A crashed or timed-out kernel is killed and restarts clean on ' +
      'the next call (timeout also resets namespace). v1: serial cells only.',
    parameters: {
      kernel: { type: 'string', description: 'python (default) or bun.' },
      code: { type: 'string', required: true, description: 'Code to execute in the persistent namespace.' },
      reset: { type: 'boolean', description: 'Clear the namespace before running (default false).' },
      timeout: { type: 'integer', description: 'Timeout ms (default 60000).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: function (_a, v) {
        return [{ type: 'text', text: (v.ok ? '' : 'ERROR: ') + String(v.stdout || '') + (v.error ? '\n' + v.error : '') }]
      },
    },
    isConcurrencySafe: function () { return false },
    timeoutMs: 120000,
    async execute(args, exec) {
      const type = args.kernel === 'bun' ? 'bun' : 'python'
      const sid = sessionId(exec)
      const cwd = sessionCwd(exec)
      const policy = sandboxPolicyFor(ctx, exec)
      const k = await ensureKernel(ctx, type, cwd, sid, policy, exec?.signal)
      const resp = await runCode(k, args.code, args.reset, args.timeout || 60000)
      return { ok: resp.ok, stdout: resp.stdout || '', error: resp.error || null }
    },
  })
}

export function apply(ctx) {
  ctx.tools.register(evalTool(ctx))
  ctx.effect(function () {
    return function () {
      Array.from(KERNELS.keys()).forEach(function (sid) { killKernel(sid) })
    }
  }, name + ': shutdown')
}
