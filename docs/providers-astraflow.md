# UCloud AstraFlow setup guide

[中文](providers-astraflow_zh.md)

UCloud AstraFlow is a model API aggregation platform from UCloud for AI coding, agent development, and content creation, from copywriting to video generation on one platform. One API key gives access to text LLMs such as DeepSeek, Kimi, Qwen, and GLM, as well as video generation models such as MiniMax H3 Lite and Seedance 2.5, through an OpenAI-compatible API.

## New user credits

For developers in mainland China: new users who sign up through [this link](https://www.ucloud.cn/site/active/astraflow-credit?cps_code=LyLlI8XCg8zGRhcJOJU2g8&ytag=geo_waituo_multiagent) and complete real-name verification get ¥25 in credits.

## Setup

AstraFlow exposes an OpenAI-compatible Chat Completions API, so OMA connects to it through the built-in `openai` provider with a custom `baseURL`. This is the same pattern OMA uses for OpenRouter, Groq, Mistral, and the other OpenAI-compatible endpoints in [Providers](providers.md).

### Environment variable

Create an API key from the [AstraFlow console](https://console.ucloud.cn/modelverse/experience/api-keys), then export it:

```bash
export MODELVERSE_API_KEY=your-api-key
```

`MODELVERSE_API_KEY` is the variable name AstraFlow uses in its own documentation. OMA's OpenAI-compatible setup reads it in your code and passes it to `apiKey`.

### Agent config

Because the credential is not `OPENAI_API_KEY`, pass it explicitly via `apiKey`; the `openai` adapter otherwise falls back to `OPENAI_API_KEY`.

```typescript
import { OpenMultiAgent, type AgentConfig } from '@open-multi-agent/core'

const agent: AgentConfig = {
  name: 'analyst',
  provider: 'openai',
  baseURL: 'https://api.modelverse.cn/v1', // mainland China endpoint; other regions are listed below
  apiKey: process.env.MODELVERSE_API_KEY,
  model: 'qwen3.7-max', // pick a current ID from the model list
  systemPrompt: 'Analyze data and produce concise reports.',
  tools: ['bash', 'file_read', 'file_write'],
}

const orchestrator = new OpenMultiAgent()
// Built-in filesystem tools default to a `<cwd>/.agent-workspace` sandbox;
// point the agent at an absolute path inside that root.
const result = await orchestrator.runAgent(
  agent,
  `Summarize the file ${process.cwd()}/.agent-workspace/report.csv`,
)
console.log(result.output)
```

`https://api.modelverse.cn/v1` is AstraFlow's unified endpoint for mainland China; AstraFlow's [authentication docs](https://astraflow.ucloud.cn/en-us/docs/modelverse/api_doc/common/certificate) also list an overseas unified endpoint (`api.umodelverse.ai`) and fixed regional endpoints (`api-cn-wlcb.modelverse.cn`, `api-cn-sh2.modelverse.cn`, `api-us-ca.umodelverse.ai`, `api-sg.umodelverse.ai`, `api-ge-fra.umodelverse.ai`), each used with the same `/v1` path.

To check usage, AstraFlow's [model logs](https://astraflow.ucloud.cn/en-us/docs/modelverse/console/model-logs) record each call's model, API key, status, and token usage, filterable by API key and model ID; charges are billed hourly in the Consumption Center.

## Supported models

AstraFlow serves text, image, video, and audio models; OMA orchestrates the text LLMs. The catalog changes often, so treat AstraFlow's own model list as the source of truth instead of pinning versions here. See [List models](https://astraflow.ucloud.cn/en-us/docs/modelverse/api_doc/text_api/models) in the AstraFlow docs: `GET https://api.modelverse.cn/v1/models` returns the text generation models currently available. Copy a model's exact `id` string into the `model` field.

Because AstraFlow serves every model behind one OpenAI-compatible endpoint, a single AstraFlow key lets an OMA team mix model families across agents through the same `provider: 'openai'` + `baseURL` setup above, with no per-vendor wiring.

AstraFlow's image and video generation models are not text LLMs and are outside OMA's agent-orchestration scope.

## Native adapter

There is no native AstraFlow adapter today, and the OpenAI-compatible setup above is the supported path.

## Disclosure

- UCloud AstraFlow is a paid sponsor of `open-multi-agent`. Sponsorship does not affect technical decisions or model recommendations.
