/**
 * dsh-hub: supervised long-running processes (REPLs, watchers, dev servers).
 *
 * Ported from omp's hub tool (plan: docs/howto/agent-deferred.md §6). A
 * process started with op:start lives between calls, its output is buffered
 * (bounded), stdin can be written with op:send, and it is cleaned up when the
 * plugin shuts down. Processes are scoped to the session that started them,
 * run under that session's file-sandbox policy via ctx.sandbox.confine, and
 * spawn through ctx.subprocess with a scrubbed environment.
 */

import { statSync } from 'node:fs'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'dsh-hub'
export const inject = ['tools', 'subprocess']

const MAX_BUFFER = 65536
const PROCS = new Map() // sessionId -> Map(procId -> entry)
let nextId = 1

function sessionKey(exec) {
  const sid = exec && exec.agent && exec.agent.session && exec.agent.session.id
  return sid || 'default'
}

function sessionCwd(exec) {
  const header = exec && exec.agent && exec.agent.session && exec.agent.session.header
  return (header && header.cwd) || process.cwd()
}

function isDir(p) {
  if (typeof p !== 'string' || p === '') return false
  try { return statSync(p).isDirectory() } catch (e) { return false }
}

function sandboxPolicyFor(ctx, exec) {
  const sp = ctx.get?.('sandboxPolicy') ?? ctx.sandboxPolicy
  if (sp && typeof sp.resolve === 'function') {
    return sp.resolve(exec?.agent ? { session: exec.agent.session } : {})
  }
  return { mode: 'workspace-write', workspaceRoot: sessionCwd(exec) }
}

function appendBuffer(entry, chunk) {
  entry.buffer += String(chunk)
  if (entry.buffer.length > MAX_BUFFER) entry.buffer = entry.buffer.slice(-MAX_BUFFER)
}

function tableFor(sid) {
  let t = PROCS.get(sid)
  if (!t) { t = new Map(); PROCS.set(sid, t) }
  return t
}

function settleWaiters(entry) {
  const ws = entry.waiters.splice(0)
  for (const fn of ws) fn()
}

async function spawnProc(ctx, command, args, cwd, policy, signal) {
  let bin = command
  if (typeof ctx.subprocess.resolveExecutable === 'function') {
    bin = await ctx.subprocess.resolveExecutable(command)
  }
  const baseArgv = [bin, ...(args || [])]
  let argv = baseArgv
  if (policy.mode !== 'danger-full-access') {
    const sandbox = ctx.get?.('sandbox') ?? ctx.sandbox
    if (!sandbox || typeof sandbox.confine !== 'function') {
      throw new Error('hub: sandbox service unavailable for confined mode "' + policy.mode + '"')
    }
    const confined = await sandbox.confine(baseArgv, { ...policy, mode: policy.mode }, signal)
    argv = confined.argv
  }
  const handle = ctx.subprocess.spawn({
    argv,
    cwd,
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    graceMs: 3000,
    signal,
  })
  const entry = {
    id: 'proc-' + nextId,
    command: command,
    args: args || [],
    handle: handle,
    buffer: '',
    startedAt: Date.now(),
    status: 'running',
    exitCode: null,
    exitedAt: null,
    waiters: [],
  }
  nextId += 1
  handle.stdout?.on('data', function (d) { appendBuffer(entry, d) })
  handle.stderr?.on('data', function (d) { appendBuffer(entry, d) })
  if (handle.stdin) handle.stdin.on('error', function () { /* reported via handle.done */ })
  handle.done.then(
    function (outcome) {
      entry.status = 'exited'
      entry.exitCode = outcome?.exitCode ?? null
      entry.exitedAt = Date.now()
      settleWaiters(entry)
    },
    function (err) {
      entry.status = 'error'
      entry.exitCode = null
      entry.exitedAt = Date.now()
      appendBuffer(entry, '\n[hub] process error: ' + String((err && err.message) || err) + '\n')
      settleWaiters(entry)
    },
  )
  return entry
}

function summary(entry) {
  return {
    id: entry.id,
    command: entry.command,
    status: entry.status,
    exitCode: entry.exitCode,
    bytes: entry.buffer.length,
    startedAt: entry.startedAt,
  }
}

function tail(entry, max) {
  const t = entry.buffer
  return t.length > max ? '... [truncated ' + (t.length - max) + ' bytes]\n' + t.slice(-max) : t
}

function waitExit(entry, timeoutMs) {
  return new Promise(function (resolve) {
    if (entry.status !== 'running') return resolve(entry)
    const timer = setTimeout(function () { finish() }, timeoutMs)
    function finish() {
      clearTimeout(timer)
      const i = entry.waiters.indexOf(finish)
      if (i >= 0) entry.waiters.splice(i, 1)
      resolve(entry)
    }
    entry.waiters.push(finish)
  })
}

const OPS = {
  start: async function (params, exec, ctx) {
    if (!params.command) throw new Error('hub: command is required')
    const sid = sessionKey(exec)
    const cwd = isDir(params.cwd) ? params.cwd : sessionCwd(exec)
    const policy = sandboxPolicyFor(ctx, exec)
    const entry = await spawnProc(
      ctx,
      String(params.command),
      Array.isArray(params.args) ? params.args.map(String) : [],
      cwd,
      policy,
      exec?.signal,
    )
    tableFor(sid).set(entry.id, entry)
    return summary(entry)
  },
  send: async function (params, exec) {
    const entry = findEntry(params.id, exec)
    if (entry.status !== 'running') throw new Error('hub: ' + params.id + ' is not running')
    entry.handle.stdin.write(String(params.input === undefined ? '' : params.input) + String.fromCharCode(10))
    return { ok: true, id: entry.id }
  },
  wait: async function (params, exec) {
    const entry = findEntry(params.id, exec)
    const timeoutMs = params.timeout_ms || 30000
    const e = await waitExit(entry, timeoutMs)
    return { id: e.id, status: e.status, exitCode: e.exitCode, output: tail(e, 8000) }
  },
  stop: async function (params, exec) {
    const entry = findEntry(params.id, exec)
    try { entry.handle.terminate() } catch (e) { /* ignore */ }
    await waitExit(entry, 3000)
    if (entry.status === 'running') await waitExit(entry, 2000)
    return { id: entry.id, status: entry.status, exitCode: entry.exitCode, output: tail(entry, 8000) }
  },
  list: async function (params, exec) {
    const sid = sessionKey(exec)
    const t = tableFor(sid)
    return { processes: Array.from(t.values()).map(function (e) { return summary(e) }) }
  },
}

function findEntry(id, exec) {
  // Strictly the calling session's table: a proc-N id from another session
  // (or guessed) is invisible to wait/send/stop here.
  const t = PROCS.get(sessionKey(exec))
  const e = t && t.get(id)
  if (e) return e
  throw new Error('hub: no such process ' + id)
}

function hubTool(ctx) {
  const opNames = Object.keys(OPS)
  return defineTool({
    name: 'hub',
    description: 'Supervise long-running processes (REPLs, watchers, dev servers) under the session ' +
      'file-sandbox policy, scoped to this session. Processes live between calls; output is buffered. Ops: ' +
      opNames.join(', ') + '. ' +
      'start: command + args (no shell). send: write a line to stdin. wait: block until exit ' +
      'or timeout. stop: terminate. list: show session processes.',
    parameters: {
      op: { type: 'string', required: true, description: 'One of: ' + opNames.join(', ') },
      command: { type: 'string', description: 'Binary to start (required for op=start).' },
      args: { type: 'array', items: { type: 'string' }, description: 'Arguments for the process.' },
      cwd: { type: 'string', description: 'Working directory (default session cwd).' },
      id: { type: 'string', description: 'Process id (from start/list).' },
      input: { type: 'string', description: 'Line to write to stdin (op=send).' },
      timeout_ms: { type: 'integer', description: 'Wait timeout in ms (default 30000).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: function (_a, v) {
        return [{ type: 'text', text: JSON.stringify(v, null, 2) }]
      },
    },
    isConcurrencySafe: function () { return false },
    timeoutMs: 60000,
    async execute(args, exec) {
      const op = OPS[args.op]
      if (!op) throw new Error('hub: unknown op ' + args.op)
      return await op(args, exec, ctx)
    },
  })
}

export function apply(ctx) {
  ctx.tools.register(hubTool(ctx))
  ctx.effect(function () {
    return function () {
      PROCS.forEach(function (t) {
        t.forEach(function (e) {
          try { e.handle.terminate() } catch (err) { /* ignore */ }
        })
      })
      PROCS.clear()
    }
  }, name + ': shutdown')
}
