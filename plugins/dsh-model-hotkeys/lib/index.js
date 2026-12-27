/**
 * dsh-model-hotkeys: Ctrl+Alt+<digit> switches the live model.
 *
 * Uses the public shortcut seam (`ctx.tuiShortcuts`), provider/model catalog
 * (`ctx.llm`) and per-agent model selection (`agent.model.select`), which
 * persists a `model/selection` event on the target session. Routes are resolved
 * by model id across every provider that lists the model, so local `llama-swap`
 * and `deepseek-official` both work without hardcoding a provider id.
 */

/** Cordis plugin name — must match the patch row / package name. */
export const name = 'dsh-model-hotkeys'

/** Shortcut registry, provider model catalogs and the live agent registry. */
export const inject = ['tuiShortcuts', 'llm', 'agents']

/** [digit, model id shown in /model, label used by shortcut list()] */
export const ROUTES = [
  ['0', 'deepseek-flash', 'DeepSeek V4.1 Flash'],
  ['1', 'gemini-3.6-flash', 'Gemini 3.6 Flash (free)'],
  ['2', 'qwen3.8-27b-abliterated', 'Qwen3.8-27B (local)'],
  ['3', 'inkling-2-mini', 'Inkling-2-Mini (local)'],
  ['4', 'inkling-2-mini-q3', 'Inkling-2-Mini Q3 (local)'],
  ['5', 'qwen3.8-27b-vision', 'Qwen3.8-27B vision (local)'],
  ['6', 'gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite (free)'],
  ['7', 'openai-fast', 'GPT-OSS 20B (Pollinations, free)'],
  ['8', 'inkling-2-mini-q4', 'Inkling-2-Mini Q4 (7900 XTX)'],
  ['9', 'gemini-3.5-flash', 'Gemini 3.5 Flash (free)'],
]

/**
 * Find the live non-subagent agent and switch it to the provider serving `modelId`.
 * Exported so a unit test can exercise it without the TUI.
 */
export async function switchToModel(ctx, modelId) {
  const agent = ctx.agents.list().find((a) => a.session?.header?.parentSession === undefined && a.model)
  if (!agent || typeof agent.model.select !== 'function') return false
  const current = agent.model.current?.()
  for (const provider of ctx.llm.listProviders()) {
    let models
    try {
      models = await ctx.llm.listModels(provider.id)
    } catch {
      continue
    }
    if (!models.some((m) => m.id === modelId)) continue
    agent.model.select({
      provider: provider.id,
      model: modelId,
      ...(current?.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
    })
    return true
  }
  return false
}

export function apply(ctx) {
  for (const [digit, modelId, label] of ROUTES) {
    ctx.effect(() =>
      ctx.tuiShortcuts.register(
        `ctrl+alt+${digit}`,
        {
          description: `Model: ${label}`,
          handler: () => switchToModel(ctx, modelId),
        },
        ctx,
      ),
    )
  }
}
