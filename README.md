# dsh-plugins

The DeepSeek Harness plugins developed for the trantor setup, extracted from
`/etc/nixos/modules/user/nix-maid/apps/` into their own flake.

Every plugin is a small npm-shaped package: a `package.json`, a `lib/` tree and,
where it exists, a `test.mjs` suite that runs with plain `node`. The host mounts
them into the `tui` dsh profile as `file:` dependencies and seeds a copy into the
profile's `node_modules`, so the plugin code lives here and only the roster,
the loader rows and the profile glue stay in `/etc/nixos`.

## Plugins

| plugin | purpose |
| --- | --- |
| `dsh-advisor` | Peer-shadow quality advisor: local Ollama model watches the agent on pre-step and injects one short advice when it matters (agent plane, non-blocking). |
| `dsh-agent-usage-reminder` | Nudge the model to delegate repetitive manual search/exploration to subagents (agent-usage-reminder; ported from oh-my-opencode ideas, pattern of repeat-tool-reminder). |
| `dsh-ast-grep` | Structural code search/rewrite via ast-grep (sg): AST-pattern search and rewrite with metavariables (ported from omp ast_grep). |
| `dsh-category-skill-reminder` | Nudge to delegate via subagent with the right skills (load_skills) after several direct work-tool calls (ported from oh-my-opencode). |
| `dsh-checkpoint` | Context checkpoint / soft rewind: replace intermediate exploration with a concise report (ported from omp checkpoint/rewind). |
| `dsh-compaction-todo-preserver` | Preserve the todo list across session compaction (re-append last todo/write snapshot on compaction/end). |
| `dsh-debug` | DAP debugging for dsh: one `debug` tool (launch/attach, breakpoints, stepping, stack/scopes/variables, evaluate, terminate) over gdb/lldb-dap/dlv/debugpy adapters (ported from omp). |
| `dsh-delegate-task-retry` | dsh harness hook: when a subagent/subagent_fork delegation fails (tool error), inject one corrective retry hint on the next pre-step (delegate-task-retry from oh-my-opencode backlog). |
| `dsh-desktop` | Linux desktop control for dsh: layered backends — native (hyprctl/grim/wtype, zero-daemon) + computer-use-linux MCP (click/drag/scroll/state, per-call) + AT-SPI (apps). |
| `dsh-diff` | dsh review surface: a `show_diff` tool that renders the uncommitted changes as a structured diff card, plus a /diff command for the working tree, the index or a ref. |
| `dsh-eval` | Persistent code kernels (Python/Bun): state survives across calls and subagents; reset clears; crashed kernel restarts clean (ported from omp eval). |
| `dsh-hashline` | Hash-anchored file reads/edits for dsh: read_hashline tags every line with a LINE#ID content-hash anchor and hashline_edit applies replace/append/prepend ops with hash validation, rejecting stale reads. |
| `dsh-herdr` | Report the dsh agent lifecycle (working/idle/blocked) to the Herdr runtime so the pane shows up as a first-class agent in the sidebar, notifications and `herdr agent wait`. |
| `dsh-hub` | Supervised long-running processes (REPLs, watchers, dev servers): start/send/wait/stop/list with buffered output (ported from omp hub). |
| `dsh-json-error-recovery` | dsh harness hook: on tool errors from edit/write (JSON parse, hash mismatch, bad args) inject a short corrective reminder on the next pre-step. |
| `dsh-keyword-detector` | dsh harness hook: detect trigger keywords in the latest user message and inject a mode/behaviour hint on the next pre-step (keyword-detector from oh-my-opencode backlog). |
| `dsh-mode` | Slash command /mode for dsh: list available agent presets or switch the default mode (agent-presets.default in settings). |
| `dsh-model-hotkeys` | Ctrl+Alt+<digit> switches the live model in the dsh TUI (DeepSeek, the local llama-swap routes, and the free key-gated gemini/pollinations routes). |
| `dsh-notepad-write-guard` | dsh harness hook: deny write/edit tools that target .agent/notepads/** (guard the notepad memory from accidental agent rewrites). |
| `dsh-notify-input` | dsh session notification: fires an OSC desktop notification when the agent stops and waits for a human — the approval card and the structured question — which the TUI's own notifyOs call sites (subagent / workflow / background task finished) do not cover. |
| `dsh-plan-format-validator` | dsh harness hook: validate exit_plan_mode plan format before it reaches the user review (heading + sections + non-empty body). |
| `dsh-read-tags` | Tag every line the built-in read tool returns with a LINE#ID content-hash anchor (identical to dsh-hashline), so read output is hashline_edit-ready. |
| `dsh-rules-injector` | Inject repository rules (rules/*.md + AGENTS.md) as additional context when touching matching files (ported from oh-my-opencode rules-injector). |
| `dsh-secrets-masker` | Redact API keys/tokens in tool-result text before the model sees it (tools/post-execute content masking; ported from omp secrets). |
| `dsh-session-tools` | Slash commands /rename, /status, /remember, /forget for dsh web sessions. |
| `dsh-snapcompact` | Snapshot frames for session compaction: records the shadowed sequence range/token count of every compaction and hands the model a short pointer to the frame. |
| `dsh-statusline` | dsh session status line in the terminal title: runs the dsh-statusline script with the session JSON on stdin and writes the first line back as OSC 1/2. |
| `dsh-task-resume-info` | dsh harness hook: on session resume/fork (session/end-seed) inject the pending task context (last todo list + recent user asks) into the next pre-step. |
| `dsh-ttsr` | Time-traveling stream rules: advisory correction injection on the agent's own output (agent plane; ported from omp hindsight/omfg-user). |
| `dsh-worktree` | dsh slash command: /worktree — create, list and remove the git worktrees that isolate parallel dsh sessions (wraps the dsh-worktree helper from the host's `packages/local-bin`). |

Two plugins stay in the host tree on purpose: `dsh-plugin-recall` and
`dsh-plugin-vetting` are forks of `truelove-dreamer`'s packages, not code we own,
and republishing them is a licensing decision rather than a packaging one.

## Layout

```
plugins/<name>/package.json   the manifest; `name` and `version` are authoritative
plugins/<name>/lib/           the plugin entry point (`main`) and its modules
plugins/<name>/test.mjs       the functional suite (some plugins have none)
package.nix                   one builder, parameterised by `name`
flake.nix                     the explicit plugin list, packages and checks
```

`package.nix` is deliberately a copy, not a build: the plugin directory becomes
a store path with `package.json` and `lib/` at its root. That is exactly what the
host needs, because `dsh-tui-ensure.sh` both pins the store path as a `file:`
dependency and repairs a profile copy from it. Keeping `test.mjs` in the store
keeps the shipped tree identical to the one the suites run against.

There is no per-plugin `package.nix` and no generated list: `flake.nix` names
every plugin explicitly, and a new plugin is a directory plus one line there.

## Using it

```nix
inputs.dsh-plugins.url = "git+file:///home/neg/src/nix/dsh-plugins";
# or, once pushed:
# inputs.dsh-plugins.url = "github:neg-serg/dsh-plugins";
inputs.dsh-plugins.inputs.nixpkgs.follows = "nixpkgs";
```

Individual packages are `inputs.dsh-plugins.packages.<system>.<plugin>`; the
`bundle` attribute (and `default`) is every plugin in one store path.

## Testing

```console
$ bash scripts/test.sh
```

The suites import `@deepseek-ai/*` peers from the harness, so they need those
packages resolvable from the repository root. The CI installs them from npm;
locally the same effect comes from pointing `node_modules/@deepseek-ai` at a dsh
install:

```console
$ dsh_store=$(dirname "$(dirname "$(readlink -f "$(command -v dsh)")")")
$ mkdir -p node_modules
$ ln -sfn "$dsh_store"/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai node_modules/@deepseek-ai
```

`scripts/test.sh` runs the green set and names the suites it does not gate.
Three of them fail on the extraction baseline (2026-11-25) with assertions that
are stale or describe unimplemented behaviour, not with missing peers:

| suite | failing assertions |
| --- | --- |
| `dsh-notify-input` | 4 — the configured notification titles (`"dsh · Confirmation needed"`, `"dsh · The agent awaits an answer"`) never reach the terminal |
| `dsh-plan-format-validator` | 2 — the rejection reason does not name the heading or the sections |
| `dsh-worktree` | 1 — a silent success prints no confirmation |

They are listed here so the gap is visible instead of silently skipped; fixing
them is follow-up work in this repository.

`nix flake check` is the packaging gate: it builds every plugin through the
`bundle`, and runs the suites that need no harness install (`dsh-diff`,
`dsh-herdr`, `dsh-notepad-write-guard`, `dsh-statusline`) in the sandbox.

## License

MIT — see [LICENSE](LICENSE).
