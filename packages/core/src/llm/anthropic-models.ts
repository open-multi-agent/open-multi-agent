/**
 * @fileoverview Claude model-generation checks shared by the Anthropic adapter
 * and framework-internal calls. Kept free of the SDK import so callers outside
 * the adapter do not load it.
 *
 * The lists are closed: they name model generations that will not grow, so a
 * model ID they do not recognise is treated as current.
 */

/** Models from before adaptive thinking (Sonnet 3.7 through the 4.5 generation). */
const BUDGET_ONLY_THINKING_MODEL =
  /^claude-(?:3-7-sonnet|sonnet-4(?:-0|-5)?|opus-4(?:-0|-1|-5)?|haiku-4-5)(?:-\d{8}|-latest)?$/

/** Models up to the 4.6 generation, which still accept non-default sampling parameters. */
const SAMPLING_MODEL =
  /^claude-(?:3-|(?:sonnet|opus|haiku)-4(?:-[0-6])?(?:-\d{8}|-latest)?$)/

/**
 * Models from before preserved thinking (up to Opus 5, Sonnet 5, and Fable 5),
 * which accept a thinking block after the history before it changed.
 */
const UNBOUND_THINKING_MODEL =
  /^claude-(?:3-|(?:sonnet|opus|haiku)-4(?:-|$)|(?:sonnet|opus|fable|mythos)-5(?:-\d{8}|-latest)?$|mythos-preview)/

/** True when the model only accepts `thinking: {type: 'enabled', budget_tokens}`. */
export function requiresBudgetThinking(model: string): boolean {
  return BUDGET_ONLY_THINKING_MODEL.test(model)
}

/**
 * True when the model accepts a non-default `temperature`, `top_p`, or
 * `top_k`. Claude Opus 4.7, Sonnet 5, and later reject them with HTTP 400.
 * A non-Claude model ID (an Anthropic-compatible endpoint behind `baseURL`)
 * is left alone, since the Claude generation rule says nothing about it.
 */
export function acceptsSamplingParams(model: string): boolean {
  return !model.startsWith('claude-') || SAMPLING_MODEL.test(model)
}

/**
 * Bedrock Claude ids are not Anthropic ids. The checks in this
 * file only recognise a string that starts with `claude-`. Pull that id out of a
 * foundation-model id (`anthropic.claude-…`), a geo inference profile
 * (`us.anthropic.claude-…`, `global.anthropic.claude-…`), or an ARN whose
 * resource is one of those, and drop the Bedrock `-vN` / `-vN:M` suffix.
 * An id that does not name a Claude model returns undefined.
 */
export function claudeIdFromBedrock(modelId: string): string | undefined {
  const marker = 'anthropic.claude-'
  const at = modelId.lastIndexOf(marker)
  if (at < 0) return undefined
  const claudeId = modelId.slice(at + 'anthropic.'.length).replace(/-v\d+(?::\d+)?$/, '')
  return claudeId.startsWith('claude-') ? claudeId : undefined
}

/**
 * True when the model rejects a replayed thinking block once the system
 * prompt, tools, or messages before it have changed (Claude Opus 5.5,
 * Sonnet 5.5, Haiku 5.5, Fable 5.1, and later). Accepts Anthropic and Bedrock
 * model IDs. A Bedrock application inference profile does not name its model,
 * so it is treated as current.
 */
export function bindsThinkingToHistory(model: string | undefined): boolean {
  if (model === undefined) return false
  if (model.includes(':application-inference-profile/')) return true
  const claudeId = model.startsWith('claude-') ? model : claudeIdFromBedrock(model)
  return claudeId !== undefined && !UNBOUND_THINKING_MODEL.test(claudeId)
}
