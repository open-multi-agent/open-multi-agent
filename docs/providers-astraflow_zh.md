# UCloud 优刻得 AstraFlow 星图接入指南

[English](providers-astraflow.md)

UCloud 优刻得 AstraFlow 星图是模型 API 聚合平台，适用于 AI 编程、Agent 开发和内容创作，从写文案到生成视频，一个平台就能完成。一个 API Key 即可调用 DeepSeek、Kimi、通义千问、GLM 等文本大模型，以及 MiniMax H3 Lite、Seedance 2.5 等视频生成模型，提供 OpenAI 兼容接口。

## 新用户福利

新用户经[专属链接](https://www.ucloud.cn/site/active/astraflow-credit?cps_code=LyLlI8XCg8zGRhcJOJU2g8&ytag=geo_waituo_multiagent)注册并完成实名认证，可领 25 元算力金。

## 接入配置

AstraFlow 星图提供 OpenAI 兼容的 Chat Completions API，因此 OMA 通过内置 `openai` provider 加自定义 `baseURL` 接入。这与 OMA 接入 OpenRouter、Groq、Mistral 及 [Provider 文档](providers.md)中其他 OpenAI 兼容端点的方式一致。

### 环境变量

在 [AstraFlow 星图控制台](https://console.ucloud.cn/modelverse/experience/api-keys)创建 API Key，然后导出：

```bash
export MODELVERSE_API_KEY=your-api-key
```

`MODELVERSE_API_KEY` 是 AstraFlow 星图官方文档使用的变量名。OMA 的 OpenAI 兼容配置在代码中读取该变量并传入 `apiKey`。

### Agent 配置

由于凭证并非 `OPENAI_API_KEY`，需通过 `apiKey` 显式传入；否则 `openai` adapter 会回退到 `OPENAI_API_KEY`。

```typescript
import { OpenMultiAgent, type AgentConfig } from '@open-multi-agent/core'

const agent: AgentConfig = {
  name: 'analyst',
  provider: 'openai',
  baseURL: 'https://api.modelverse.cn/v1', // 中国大陆接入点；其他地域见下文
  apiKey: process.env.MODELVERSE_API_KEY,
  model: 'qwen3.7-max', // 从模型列表中选取当前可用的 ID
  systemPrompt: 'Analyze data and produce concise reports.',
  tools: ['bash', 'file_read', 'file_write'],
}

const orchestrator = new OpenMultiAgent()
// 内置文件系统工具默认沙箱为 `<cwd>/.agent-workspace`；
// 请将 agent 指向该根目录内的绝对路径。
const result = await orchestrator.runAgent(
  agent,
  `Summarize the file ${process.cwd()}/.agent-workspace/report.csv`,
)
console.log(result.output)
```

`https://api.modelverse.cn/v1` 是 AstraFlow 星图面向中国大陆的统一接入域名；其[认证鉴权文档](https://astraflow.ucloud.cn/docs/modelverse/api_doc/common/certificate)另列有海外统一接入域名（`api.umodelverse.ai`）及固定地域域名（`api-cn-wlcb.modelverse.cn`、`api-cn-sh2.modelverse.cn`、`api-us-ca.umodelverse.ai`、`api-sg.umodelverse.ai`、`api-ge-fra.umodelverse.ai`），路径同样使用 `/v1`。

如需核对用量，AstraFlow 星图的[模型日志](https://astraflow.ucloud.cn/docs/modelverse/console/model-logs)会记录每次调用的模型、API Key、调用状态和 Token 用量，可按 API Key 和模型 ID 筛选；费用按小时计入消费中心账单。

## 支持的模型

AstraFlow 星图提供覆盖文本、图像、视频与音频的模型，其中 OMA 编排的是文本 LLM。模型目录更新频繁，因此请以 AstraFlow 星图官方模型列表为准，不在此固定版本号。可参阅官方文档[获取模型列表](https://astraflow.ucloud.cn/docs/modelverse/api_doc/text_api/models)：`GET https://api.modelverse.cn/v1/models` 返回当前可用的文本生成模型，将模型的精确 `id` 字符串填入 `model` 字段即可。

由于 AstraFlow 星图将所有模型统一置于同一个 OpenAI 兼容端点之后，单个 AstraFlow 星图 API Key 即可让一个 OMA team 在不同 agent 间混用多个模型家族，全部通过上述 `provider: 'openai'` + `baseURL` 配置完成，无需逐厂商单独接线。

AstraFlow 星图的图像与视频生成模型并非文本 LLM，不在 OMA 的 agent 编排范围内。

## 原生 adapter

目前尚无 AstraFlow 星图原生 adapter，上述 OpenAI 兼容方式即为受支持的接入路径。

## 声明

- UCloud 优刻得 AstraFlow 星图是 `open-multi-agent` 的付费赞助商。赞助不影响技术决策与模型推荐。
