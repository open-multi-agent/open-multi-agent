# Providers

`open-multi-agent` keeps the agent config shape stable across hosted, cloud, and local providers. Change `provider`, `model`, and the relevant credential; the rest of your team definition stays the same.

To restrict connections opened by enforceable built-in LLM adapters, see the
[framework-owned LLM egress policy](egress-policy.md). That policy deliberately
does not claim to sandbox tools, subprocesses, MCP servers, or application-owned
exporters.

The supported runtime is Node.js 22 or newer. Projects that still need Node.js
20 can stay on `@open-multi-agent/core` 1.26.x, the last release line that
supports it. Core uses OpenAI SDK v7 for OpenAI and OpenAI-compatible Chat
Completions endpoints.

```typescript
const agent = {
  name: 'my-agent',
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
  systemPrompt: 'You are a helpful assistant.',
}
```

## Built-in provider shortcuts

The framework ships a wired-in provider name for each of these. Set `provider` and the env var, and the adapter handles the endpoint.

> Under the hood, Anthropic, Gemini, and Bedrock use provider-specific APIs. The other built-in shortcuts are pre-configured wrappers around OpenAI-compatible endpoints; same wire format as the OpenAI-compatible table below, with the `baseURL` already supplied.

| Provider | Config | Env var | Example model | Notes |
|----------|--------|---------|---------------|-------|
| Anthropic (Claude) | `provider: 'anthropic'` | `ANTHROPIC_API_KEY` | `claude-sonnet-4-6` | Native Anthropic SDK. Requires `npm install @anthropic-ai/sdk`. |
| Gemini | `provider: 'gemini'` | `GEMINI_API_KEY`, falling back to `GOOGLE_API_KEY` | `gemini-2.5-pro` | Native Google GenAI SDK. Requires `npm install @google/genai`. |
| OpenAI (GPT) | `provider: 'openai'` | `OPENAI_API_KEY` | `gpt-4o` | |
| Azure OpenAI | `provider: 'azure-openai'` | `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_ENDPOINT` | `my-azure-deployment` (placeholder: your Azure deployment name) | Optional `AZURE_OPENAI_API_VERSION`, `AZURE_OPENAI_DEPLOYMENT`. |
| GitHub Copilot | `provider: 'copilot'` | `GITHUB_COPILOT_TOKEN` (falls back to `GITHUB_TOKEN`) | `gpt-4o` | Custom token-exchange flow on top of OpenAI protocol. |
| Grok (xAI) | `provider: 'grok'` | `XAI_API_KEY` | `grok-4` | OpenAI-compatible; endpoint is `api.x.ai/v1`. |
| NVIDIA NIM | `provider: 'nvidia'` | `NVIDIA_API_KEY` | `nvidia/nemotron-3.5-super-vl-120b-a12b` | OpenAI-compatible; endpoint is `integrate.api.nvidia.com/v1`. Pass `baseURL` for a self-hosted NIM. Smaller options include `nvidia/nemotron-3.5-lightning-30b-a3b` and `nvidia/nemotron-3.5-bolt-e4b`. See [`providers/nvidia`](../packages/core/examples/providers/nvidia.ts). |
| Venice | `provider: 'venice'` | `VENICE_API_KEY` | `z-ai-glm-5-3-flash` | OpenAI-compatible; endpoint is `api.venice.ai/api/v1`. Model IDs are listed at `GET /models`; pass Venice options such as `venice_parameters` through `extraBody`. See [`providers/venice`](../packages/core/examples/providers/venice.ts). |
| Fluence | `provider: 'fluence'` | `FLUENCE_API_KEY` | `deepseek/deepseek-v4.1-flash` | OpenAI-compatible; endpoint is `api.fluence.cloud/v1`. Model IDs are vendor-prefixed and listed at `GET /models` (no key needed). See [`providers/fluence`](../packages/core/examples/providers/fluence.ts). |
| DeepSeek | `provider: 'deepseek'` | `DEEPSEEK_API_KEY` | `deepseek-flash` | OpenAI-compatible Chat Completions. `deepseek-flash` is DeepSeek-V4.1-Flash and `deepseek-v4-pro` is DeepSeek-V4-Pro-0813. `deepseek-flash` carries no version because DeepSeek moves the name to the current Flash generation; the older `deepseek-v4-flash` is still accepted but that model is retired and those requests are served by V4.1-Flash. Both support 1M context, 384K max output, and enable thinking by default (opt out with `thinking: { enabled: false }`). Both endpoints also offer DeepSeek's native Responses API, while OMA's built-in adapter uses Chat Completions. Legacy `deepseek-chat` / `deepseek-reasoner` were retired on 2026-07-24. |
| Doubao (Volcengine) | `provider: 'doubao'` | `ARK_API_KEY` | `doubao-seed-1-8-251228` | OpenAI-compatible. ByteDance Volcengine Ark endpoint `https://ark.cn-beijing.volces.com/api/v3`. See [`providers/doubao`](../packages/core/examples/providers/doubao.ts). |
| Hunyuan (Tencent MaaS / TokenHub) | `provider: 'hunyuan'` | `HUNYUAN_API_KEY` | `hy3-preview` | OpenAI-compatible. Default endpoint `https://tokenhub.tencentmaas.com/v1` (Tencent's current platform; `sk-...` keys, Hunyuan 3 models). Tool calling verified on `hy3-preview`. See [`providers/hunyuan`](../packages/core/examples/providers/hunyuan.ts). |
| Hunyuan (legacy Tencent Cloud) | `provider: 'hunyuan'` + `HUNYUAN_BASE_URL` | `HUNYUAN_API_KEY` | `hunyuan-turbos-latest` | Legacy endpoint `https://api.hunyuan.cloud.tencent.com/v1` (console.cloud.tencent.com/hunyuan key; separate key namespace). Tencent has announced this platform is being retired (sales stop 2026-06-30, full shutdown 2026-09-30). Set `HUNYUAN_BASE_URL=https://api.hunyuan.cloud.tencent.com/v1` to target it until then. Tool calling verified on `hunyuan-turbos` and `hunyuan-functioncall`. |
| MiniMax (global) | `provider: 'minimax'` | `MINIMAX_API_KEY` | `MiniMax-M4`, `MiniMax-M3.1-Flash`, `MiniMax-M3` | OpenAI-compatible; these models accept text, image, and video content blocks. |
| MiniMax (China) | `provider: 'minimax'` + `MINIMAX_BASE_URL` | `MINIMAX_API_KEY` | `MiniMax-M4`, `MiniMax-M3.1-Flash`, `MiniMax-M3` | Set `MINIMAX_BASE_URL=https://api.minimaxi.com/v1`; these models accept text, image, and video content blocks. |
| MiMo | `provider: 'mimo'` | `MIMO_API_KEY` (+ optional `MIMO_BASE_URL`) | `mimo-v2.5-pro` | OpenAI-compatible. Defaults to pay-as-you-go endpoint `https://api.xiaomimimo.com/v1`; Token Plan keys (`tp-...`) require the cluster base URL from your subscription page, such as `https://token-plan-cn.xiaomimimo.com/v1`. Supports reasoning/tool-call loops through the built-in MiMo adapter. See [`providers/mimo`](../packages/core/examples/providers/mimo.ts). |
| Qiniu | `provider: 'qiniu'` | `QINIU_API_KEY` | `deepseek-v3` | OpenAI-compatible. Endpoint `https://api.qnaigc.com/v1`; multiple model families, see [Qiniu AI docs](https://developer.qiniu.com/aitokenapi/12882/ai-inference-api). |
| AWS Bedrock | `provider: 'bedrock'` | none (AWS SDK credential chain) | `us.anthropic.claude-haiku-4-5-20251001-v1:0` | No API key. Set `AWS_REGION` or pass `region` as the 4th arg to `createAdapter`. Credentials come from env vars, shared config, or IAM role. Newer Claude models can require a cross-region inference profile prefix such as `us.`. Also supports Llama, Mistral, and Cohere. See [`providers/bedrock`](../packages/core/examples/providers/bedrock.ts). Requires `npm install @aws-sdk/client-bedrock-runtime`. |

### MiniMax text defaults and thinking

`oma provider template minimax` and the [MiniMax example](../packages/core/examples/providers/minimax.ts)
use `MiniMax-M3.1-Flash`. Set `model: 'MiniMax-M4'` to opt in for a single agent.
Agents without a model can inherit it from the orchestrator's `defaultModel`. M4
supports a 1,000,000-token context and up to 262,144 output tokens per request.
Saved, legacy, and custom model IDs are forwarded unchanged.

Both regional endpoints use Chat Completions. M4 and M3.1 Flash require adaptive
thinking. Set `thinking: { enabled: true, effort: 'high' }` to select an effort.
The typed options are `low`, `medium`, `high`, and `max`; use
`extraBody: { reasoning_effort: 'xhigh' }` for `xhigh`. Without an explicit effort
the server defaults to `max`. Setting `enabled: false` raises an error before the
request. M3 still accepts disabled thinking and ignores effort.

For M4 and M3.1 Flash, OMA replays the model's own `reasoning_content` alongside
its tool calls on the next turn. Foreign reasoning follows the existing opt-in
text fallback. Explicit `extraBody` fields remain the provider-native override,
so callers are responsible for their validity. M4 and M3.1 Flash do not accept
`reasoning_effort: 'none'` or `reasoning_split: false`. Flash does not accept `service_tier`.
See the [MiniMax API reference](https://platform.minimax.io/docs/api-reference/text-openai-api.md).

## OpenAI-compatible providers

No bundled shortcut is needed when a server speaks OpenAI Chat Completions. Use `provider: 'openai'` and point `baseURL` at the service.

| Service | Config | Env var | Example model | Notes |
|---------|--------|---------|---------------|-------|
| Ollama (local) | `provider: 'openai'` + `baseURL: 'http://localhost:11434/v1'` | none | `llama3.1` | |
| vLLM (local) | `provider: 'openai'` + `baseURL` | none | server-loaded | |
| LM Studio (local) | `provider: 'openai'` + `baseURL` | none | server-loaded | |
| llama.cpp server (local) | `provider: 'openai'` + `baseURL` | none | server-loaded | |
| OpenRouter | `provider: 'openai'` + `baseURL: 'https://openrouter.ai/api/v1'` + `apiKey` | `OPENROUTER_API_KEY` | `openai/gpt-4o-mini` | |
| Groq | `provider: 'openai'` + `baseURL: 'https://api.groq.com/openai/v1'` | `GROQ_API_KEY` | `llama-3.3-70b-versatile` | |
| Mistral | `provider: 'openai'` + `baseURL: 'https://api.mistral.ai/v1'` | `MISTRAL_API_KEY` | `mistral-large-latest` | See [`providers/mistral`](../packages/core/examples/providers/mistral.ts). |
| MiMo | `provider: 'openai'` + `baseURL: 'https://api.xiaomimimo.com/v1'` | `MIMO_API_KEY` | `mimo-v2.5-pro` | Prefer the built-in `mimo` provider when using tool-calling agent loops. Token Plan users should set their `token-plan-*.xiaomimimo.com/v1` base URL. |
| Zhipu GLM | `provider: 'openai'` + `baseURL: 'https://open.bigmodel.cn/api/paas/v4'` | `ZHIPU_API_KEY` | `glm-4-plus` | See [`providers/zhipu`](../packages/core/examples/providers/zhipu.ts). |
| Qwen (DashScope) | `provider: 'openai'` + `baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1'` | `DASHSCOPE_API_KEY` | `qwen-plus` | See [`providers/qwen`](../packages/core/examples/providers/qwen.ts). |
| Moonshot AI (Kimi) | `provider: 'openai'` + `baseURL: 'https://api.moonshot.ai/v1'` | `MOONSHOT_API_KEY` | `kimi-k2.5` | See [`providers/moonshot`](../packages/core/examples/providers/moonshot.ts). |
| LiteLLM (proxy) | `provider: 'openai'` + `baseURL: 'http://localhost:4000/v1'` + `apiKey` | `LITELLM_API_KEY` (if proxy auth enabled) | any model on your proxy | [LiteLLM](https://github.com/BerriAI/litellm) unifies 100+ providers (OpenAI, Anthropic, Azure, Bedrock, Vertex, etc.) behind one OpenAI-compatible endpoint. Run `litellm --config config.yaml` and point `baseURL` at the proxy. |

Other services can be connected the same way if they implement the OpenAI Chat Completions API, but they are not listed as verified providers here. For services where the key is not `OPENAI_API_KEY`, pass it explicitly via `apiKey`; otherwise the `openai` adapter falls back to `OPENAI_API_KEY`.

### Sponsor listing

[Atlas Cloud](https://www.atlascloud.ai/console/coding-plan) is a paid sponsor of `open-multi-agent`; sponsorship does not affect technical decisions or model recommendations. It is reachable through the same OpenAI-compatible path (`provider: 'openai'` + `baseURL: 'https://api.atlascloud.ai/v1'` + `apiKey`) and is listed here as a sponsor rather than an OMA-verified provider. See the [Atlas Cloud setup guide](providers-atlascloud.md).

[UCloud AstraFlow](https://www.ucloud.cn/site/active/astraflow-credit?cps_code=LyLlI8XCg8zGRhcJOJU2g8&ytag=geo_waituo_multiagent) is a paid sponsor of `open-multi-agent`; sponsorship does not affect technical decisions or model recommendations. It is reachable through the same OpenAI-compatible path (`provider: 'openai'` + `baseURL: 'https://api.modelverse.cn/v1'` + `apiKey`) and is listed here as a sponsor rather than an OMA-verified provider. See the [UCloud AstraFlow setup guide](providers-astraflow.md).

OMA registers JSON-schema `function` tools. If an OpenAI-compatible response
contains the separate `custom` tool-call variant, the adapter raises
`UnsupportedToolCallError` instead of dropping the call or presenting an empty
successful turn.

## Credential and endpoint defaults

An agent that omits `model`, `provider`, `baseURL`, or `apiKey` inherits the
orchestrator's `defaultModel`, `defaultProvider`, `defaultBaseURL`, and
`defaultApiKey`. The rule is a plain `??` per field, so an agent overrides only
the fields it sets and the others still come from the orchestrator:

```typescript
const oma = new OpenMultiAgent({
  defaultProvider: 'openai',
  defaultBaseURL: 'https://api.groq.com/openai/v1',
  defaultApiKey: process.env.GROQ_API_KEY,
  defaultModel: 'llama-3.3-70b-versatile',
})

const team = oma.createTeam('research', {
  name: 'research',
  agents: [
    // Inherits provider, baseURL, apiKey, and model from the orchestrator.
    { name: 'writer', systemPrompt: 'You are a technical writer.' },
    // Switches provider: every endpoint-shaped field has to move together.
    {
      name: 'auditor',
      systemPrompt: 'You audit drafts for factual errors.',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      apiKey: process.env.ANTHROPIC_API_KEY,
      baseURL: 'https://api.anthropic.com',
    },
  ],
})
```

`defaultApiKey` is what makes a whole team point at one non-OpenAI
OpenAI-compatible endpoint without repeating the key on every agent, which is
why the runnable provider examples for Groq, OpenRouter, Zhipu, Qwen, Moonshot,
Mistral, Doubao, and Hunyuan all set it once on the orchestrator.

**There is no way to un-inherit a field.** `??` treats an explicit `undefined`
as "not set", so an agent that switches `provider` while the orchestrator sets
`defaultBaseURL` still receives that base URL unless it supplies its own. Set
`baseURL` alongside `provider` and `apiKey` whenever one agent leaves the
orchestrator's endpoint, or leave `defaultBaseURL` unset and give the endpoint
to the agents that need it. Providers that never use a base URL are unaffected:
`gemini` takes only an API key, and `copilot` and `bedrock` warn and ignore it.

The inheritance applies uniformly across `runAgent()`, coordinator and worker
agents, and the ephemeral proposer/judge agents in
[consensus](consensus.md), so a `defaultApiKey` set once reaches every LLM call
OMA makes. Two exceptions: `AgentConfig.adapter` (including the AI SDK bridge)
takes over the transport and ignores `provider`, `apiKey`, and `baseURL`
entirely, and `bedrock` uses the AWS SDK credential chain rather than an API
key.

When neither the agent nor the orchestrator supplies a key, the adapter falls
back to its provider's standard environment variable, which is the column in
the tables above. `egressPolicy` is the one field that does not follow the `??`
rule: agent and run policies intersect with the orchestrator default, so they
can narrow inherited network access but never widen it.

## Sampling parameters

`AgentConfig` exposes the sampling knobs directly. `temperature` and `topP` are
the two that reach essentially every adapter; the rest exist for narrower
targets and are forwarded only where the wire format accepts them.

| `AgentConfig` field | Wire field | Anthropic | OpenAI and OpenAI-compatible built-ins | Azure OpenAI | Copilot | Gemini | Bedrock |
|---|---|---|---|---|---|---|---|
| `temperature` | `temperature` | yes | yes | yes | yes | yes | yes |
| `topP` | `top_p` | yes | yes | yes | no | yes (`topP`) | yes (`topP`) |
| `topK` | `top_k` | yes | yes | no | no | yes (`topK`) | Claude, Nova, and Mistral 7B / Mixtral, via `additionalModelRequestFields` |
| `minP` | `min_p` | no | yes | no | no | no | no |
| `frequencyPenalty` | `frequency_penalty` | no | yes | yes | no | no | no |
| `presencePenalty` | `presence_penalty` | no | yes | yes | no | no | no |
| `parallelToolCalls` | `parallel_tool_calls` | no | yes | yes | no | no | no |
| `extraBody` | merged into the request | yes | yes | yes | no | yes, into `config` | yes, into `additionalModelRequestFields` |

"OpenAI and OpenAI-compatible built-ins" is the `openai` adapter and every
provider that extends it: `deepseek`, `doubao`, `grok`, `nvidia`, `venice`,
`fluence`, `hunyuan`, `minimax`, `mimo`, and `qiniu`.

Two caveats the table cannot express:

- **Forwarded is not the same as accepted.** The `openai` adapter sends `top_k`
  and `min_p` because OpenAI-compatible local servers (vLLM, llama-server) use
  them; cloud OpenAI rejects them. They belong on a local endpoint, not on
  `api.openai.com`. Azure OpenAI omits both deliberately for the same reason.
- **Unsupported fields are dropped, not errors.** An adapter that does not map a
  field simply leaves it out of the request, so one config is safe to reuse
  across a mixed-provider team.

Anthropic omits `temperature`, `topP`, and `topK` for Claude Opus 4.7,
Sonnet 5, and later models that reject these sampling parameters. Model IDs
that do not start with `claude-`, such as a non-Claude model behind an
Anthropic-compatible `baseURL`, keep them. Explicit provider-native values in
`extraBody` are still forwarded.

The Anthropic adapter needs `@anthropic-ai/sdk` 1.16 or newer as an optional
peer dependency; without it, `provider: 'anthropic'` fails with the install
command. The adapter picks the Messages API version per request.
Requests to the Anthropic API use `2026-10-21`, except a request that carries
`temperature`, `top_p`, or `top_k` (set for a model that still accepts them,
or passed in `extraBody`): `2026-10-21` rejects those on every model, so that
request uses `2023-06-01`. Requests to an Anthropic-compatible `baseURL` (any
host other than `api.anthropic.com`, from the constructor or
`ANTHROPIC_BASE_URL`) always use `2023-06-01`, the version those gateways
implement. The adapter sends the API key as `X-Api-Key` rather than SDK 1.x's
`Authorization: Bearer`, which some gateways do not accept.

Bedrock uses that same Claude generation rule. It recognises a foundation-model
id (`anthropic.claude-…`), a geo inference profile (`us.anthropic.claude-…`,
`global.anthropic.claude-…`, and the other regional prefixes), and an ARN whose
resource id is one of those. The Bedrock `-vN` / `-vN:M` suffix is ignored when
deciding. Opus 4.7, Opus 4.8, Sonnet 5, and later Claude ids drop `temperature`,
`topP`, and `topK`; older Claude ids and non-Claude models (Llama, Nova, and
the rest) keep `temperature` and `topP`. `topK` has no Converse field, so it
goes into `additionalModelRequestFields` in the model's native shape: `top_k`
for Claude and the Mistral text-completion models (Mistral 7B, Mixtral), `inferenceConfig.topK` for Nova, and it is omitted for other
families (Llama, Titan, Mistral Large, …), which reject an unknown `top_k`.
`extraBody` is still copied into
`additionalModelRequestFields`. An application inference profile ARN that does
not contain the model id is left unchanged, because the id alone does not say
which model it routes to.

Anthropic requests for `claude-` models turn on automatic prompt caching
(`cache_control: { type: 'ephemeral' }`), so each turn of an agent loop reads
the tools, system prompt, and earlier history from cache. Reported
`input_tokens` still counts cache reads and writes, so token budgets are
unchanged, and
[`cache_read_input_tokens`](budgets-and-limits.md#prompt-cache-hits) says how
many of them were reads. Caching stays off by default where a cache write would
not be read back: model ids that do not start with `claude-` (a non-Claude model
behind an Anthropic-compatible `baseURL`), agents that set `compressToolResults`
or a `sliding-window` context strategy (both rewrite earlier history before
every call), and the one-off summary request of the `summarize` strategy. An
explicit `extraBody.cache_control` always wins: set it to turn caching on in
those cases, or to `null` to turn it off, which also works in the JSON configs
the `oma` CLI reads.

Gemini forwards `topK` on `GenerateContentConfig`. Gemini 3.6 and later
ignore a custom value; earlier models accept it. The adapter does not send
`frequencyPenalty` or `presencePenalty`. The Gemini API returns 400
("Penalty is not enabled") for those fields on Gemini 2.5 and on Gemini
3.x Flash, so a shared agent config that sets them stays safe.

`extraBody` is spread between the sampling parameters and the structural fields.
It can therefore override `temperature`, `topP`, and the rest, but not
transport-level fields (`model`, `messages`, `tools`, `stream`, Anthropic's
`system`, and Gemini's `systemInstruction`, `toolConfig`, `abortSignal`). Use it
for server-specific knobs with no framework field, such as vLLM's
`repetition_penalty`.

## Budget ceilings and governed runs

Token accounting is provider-independent. Cost accounting remains
application-owned because provider prices, cached-token rules, regions, and
contract rates vary. Configure `estimateCost` once, then place a ceiling on the
orchestrator or on an individual team run:

```typescript
const orchestrator = new OpenMultiAgent({
  maxCostBudget: 1,
  estimateCost: (usage, context) => priceTable[context.model](usage),
})

const result = await orchestrator.runTeam(team, goal, {
  governanceIntent: 'required',
  requiredRoles: ['reviewer', 'security'],
  maxCostBudget: 0.25,
})
```

When both scopes set a ceiling, the lower value wins. The same applies to
`maxTokenBudget`. A required run that exhausts the effective ceiling before its
required execution facts are complete reports
`governanceConclusion: 'unsatisfied'` and `governanceReason: 'budget'`; it is
not presented as a clean governance success. An application `mode`
wins over the required topology, but an unmet floor is disclosed as
`unsatisfied` / `overridden` with the `governance-overridden` flag. Automatic
routing has the lowest priority.

For `governanceIntent: 'preferred'`, set
`preferredUnderBudget: 'degrade'` to choose Single whenever an effective
ceiling applies. The result carries `review-skipped-due-to-budget`, while the
soft preference remains `not-applicable` to the required-governance verdict.
The default is `attempt`, preserving existing behavior.

These controls do **not** run a preflight price or latency estimator.
`estimateCost` converts usage after each provider response, and Token/cost
checks still happen at existing turn/task boundaries, so a run can overshoot by
one model turn. `preferredUnderBudget: 'degrade'` is an application-declared
policy choice, not a prediction that a particular plan would exceed budget.

This section covers only the provider-facing side of budgeting. For every
ceiling OMA enforces, where each one is checked, and what a run reports when one
trips, see [budgets and limits](budgets-and-limits.md).

## Vercel AI SDK (optional)

The AI SDK model is an opaque application-supplied transport. When
`egressPolicy` is configured, OMA rejects `AISdkAdapter` before invocation
rather than claiming it can constrain the model's requests. Use the provider's
own transport controls or an infrastructure firewall when the bridge needs an
egress boundary; see [framework-owned LLM egress policy](egress-policy.md).

The AI SDK bridge routes an agent through [any AI SDK provider](https://ai-sdk.dev/providers) instead of the built-in `provider` factory. Install the optional peers with `npm i ai @ai-sdk/<provider>`; the peer range accepts AI SDK 5, 6, and 7, and AI SDK 7 requires Node.js >= 22.

Pass `adapter: new AISdkAdapter(model)` on `AgentConfig`. When `adapter` is set, `provider`, `apiKey`, `baseURL`, and `region` are ignored for that agent. Mixed teams work as usual: only agents with `adapter` use the AI SDK.

```typescript
import { openai } from '@ai-sdk/openai'
import { AISdkAdapter } from '@open-multi-agent/core/ai-sdk'
import { OpenMultiAgent } from '@open-multi-agent/core'

const oma = new OpenMultiAgent()
await oma.runAgent(
  {
    name: 'researcher',
    model: 'gpt-4o',
    adapter: new AISdkAdapter(openai('gpt-4o')),
    systemPrompt: 'You are a researcher.',
  },
  'What are the latest AI trends?',
)
```

The coordinator accepts the same hook via `runTeam(team, goal, { coordinator: { adapter: new AISdkAdapter(...) } })`. For a full application, see [`integrations/with-vercel-ai-sdk`](../packages/core/examples/integrations/with-vercel-ai-sdk/).

## Image models

Image generation and editing do not go through `provider` or `LLMAdapter`. They
use `ImageModelAdapter` and `runImage()`, with built-in adapters for the OpenAI
Images API (`OPENAI_API_KEY`, `OPENAI_BASE_URL`), OpenRouter
(`OPENROUTER_API_KEY`), Seedream on Volcengine Ark (`ARK_API_KEY`), and Black
Forest Labs (`BFL_API_KEY`). The
OpenRouter image adapter is separate from the text route above because its
image endpoint has its own request shape. See
[image generation](image-generation.md).

## Extended thinking / reasoning

One `thinking` config on `AgentConfig` maps to each provider's native reasoning setting:

```typescript
const agent = {
  name: 'deep-reasoner',
  provider: 'anthropic',
  model: 'claude-opus-4-6',
  systemPrompt: 'Reason carefully before answering.',
  thinking: { enabled: true, budgetTokens: 8_000 },
}
```

- `budgetTokens` maps to Anthropic `thinking.budget_tokens` and Gemini `thinkingConfig.thinkingBudget`. Claude Opus 4.7, Sonnet 5, and later models reject `budget_tokens`; omit `budgetTokens` and the Anthropic adapter sends adaptive thinking instead. Models from before adaptive thinking (Sonnet 3.7 through the 4.5 generation) still receive a 1024-token default budget.
- `effort` (`'low' | 'medium' | 'high'`) maps to OpenAI-compatible `reasoning_effort`. Values outside the framework union (such as `'minimal'` or `'none'`) can be passed via `extraBody: { reasoning_effort: '<value>' }`.
- DeepSeek additionally maps `enabled` to `thinking: { type: 'enabled' | 'disabled' }` and accepts `effort: 'max'`. DeepSeek V4 enables thinking by default at `high` effort when no framework-level thinking config is supplied. Other built-in OpenAI-family adapters ignore the DeepSeek-only `max` value. Explicit `extraBody` values take precedence.
- Claude Opus 5.5, Opus 5.6, and Sonnet 5.6 always think, and thinking counts toward `maxTokens`, which the Anthropic and Bedrock adapters default to 4096. Set `maxTokens` explicitly for these models: a response that reaches the limit while thinking has little or no text, and [the run reports it as truncated](budgets-and-limits.md#output-ceiling-per-response-maxtokens). 16,000 is a reasonable start. Agents use non-streaming requests, and the Anthropic SDK refuses those above 21,333. To spend less on thinking, lower the effort; on the Anthropic provider that is `extraBody: { output_config: { effort: 'low' } }`.
- Adapters ignore fields they don't recognise, so one config is safe across a mixed-provider team.

Reasoning is streamed as `reasoning` events. Current Claude models also tie thinking to the exact history before it; see [Claude thinking blocks after a rewrite](context-management.md#claude-thinking-blocks-after-a-rewrite). Preserving reasoning across a provider switch is opt-in via `preserveReasoningAsText`; see [context management](context-management.md) and [`patterns/cross-provider-reasoning`](../packages/core/examples/patterns/cross-provider-reasoning.ts).

## Local model tool-calling

The framework supports tool-calling with local models served by Ollama, vLLM, LM Studio, or llama.cpp. Tool-calling is handled natively through the OpenAI-compatible API.

The local models exercised so far are the ones behind the runnable examples in this repository: Gemma 4 on Ollama ([`providers/gemma4-local`](../packages/core/examples/providers/gemma4-local.ts)), Llama 3.1 on Ollama ([`providers/ollama`](../packages/core/examples/providers/ollama.ts)), and a quantized Qwen2.5 on vLLM or llama-server ([`providers/local-quantized`](../packages/core/examples/providers/local-quantized.ts)). Those examples are run by hand against a local server you start yourself.

The automated coverage underneath them is narrower: `packages/core/tests/text-tool-extractor.test.ts` unit-tests the text tool-call extractor against the formats it recognizes, including bare JSON, fenced code blocks, and Hermes-style `<tool_call>` tags. It pins those output shapes, not any particular model. **No local model is covered by the end-to-end suite.** `packages/core/tests/e2e/` contains only hosted-provider cases; the whole directory is excluded from `npm test` unless `RUN_E2E` is set, and each suite then skips itself without its provider's credentials. Treat any other local model, and any other quantization or serving stack, as unverified here and check it against your own workload. Ollama publishes its tool-capable models at [ollama.com/search?c=tools](https://ollama.com/search?c=tools).

If a local model returns tool calls as text instead of the `tool_calls` wire format, the framework automatically extracts them from the text output. This helps with thinking models or misconfigured local servers.

Use `timeoutMs` on `AgentConfig` for slow local inference:

```typescript
const localAgent = {
  name: 'local',
  model: 'llama3.1',
  provider: 'openai',
  baseURL: 'http://localhost:11434/v1',
  apiKey: 'ollama',
  tools: ['bash', 'file_read'],
  timeoutMs: 120_000,
}
```

Highly quantized MoE models on consumer hardware can fall into repetition loops or hallucinate tool-call schemas under default sampling. A local OpenAI-compatible server is the one target that accepts the full set: `temperature`, `topP`, `topK`, `minP`, `frequencyPenalty`, `presencePenalty`, `parallelToolCalls`, and `extraBody` for server-specific knobs such as vLLM's `repetition_penalty`. See [sampling parameters](#sampling-parameters) for what each adapter forwards, and [`providers/local-quantized`](../packages/core/examples/providers/local-quantized.ts) for a complete setup.

## Troubleshooting

- Model not calling tools? Confirm it appears in Ollama's [Tools category](https://ollama.com/search?c=tools).
- Using Ollama? Update to the latest version with `ollama update`.
- Proxy interfering with local servers? Use `no_proxy=localhost`.
