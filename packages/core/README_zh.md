<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/open-multi-agent/open-multi-agent/main/.github/brand/logo-mark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/open-multi-agent/open-multi-agent/main/.github/brand/logo-mark-light.svg">
    <img alt="" src="https://raw.githubusercontent.com/open-multi-agent/open-multi-agent/main/.github/brand/logo-mark-light.svg" width="72">
  </picture>
  <br>OMA
</h1>

<p align="center">
  <strong>Agent 的所有权、审批权与审计权，归于使用它的组织。</strong><br/>
  OMA（Open Multi-Agent）是自托管的 TypeScript Agent 运行时，支持多 Agent 编排、人工审批与离线运行分析。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@open-multi-agent/core"><img src="https://img.shields.io/npm/v/@open-multi-agent/core" alt="npm version"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/node/v/@open-multi-agent/core" alt="Node.js version"></a>
  <a href="https://github.com/open-multi-agent/open-multi-agent/actions/workflows/ci.yml"><img src="https://github.com/open-multi-agent/open-multi-agent/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/open-multi-agent/open-multi-agent/actions/workflows/supply-chain-audit.yml"><img src="https://github.com/open-multi-agent/open-multi-agent/actions/workflows/supply-chain-audit.yml/badge.svg" alt="Supply chain audit"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT License"></a>
  <a href="https://codecov.io/gh/open-multi-agent/open-multi-agent"><img src="https://codecov.io/gh/open-multi-agent/open-multi-agent/graph/badge.svg" alt="codecov"></a>
</p>

<p align="center">
  <a href="https://open-multi-agent.com/zh/?utm_source=github&utm_medium=package_readme">官网</a> ·
  <a href="https://open-multi-agent.com/zh/getting-started/introduction/?utm_source=github&utm_medium=package_readme">文档</a> ·
  <a href="https://www.npmjs.com/package/@open-multi-agent/core">npm</a> ·
  <a href="https://github.com/open-multi-agent/open-multi-agent/issues">问题反馈</a>
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>中文</strong>
</p>

<br />

`@open-multi-agent/core` 是面向 TypeScript 后端的 OMA 编排运行时。你可以交给它一个 Agent、一张显式任务图，或一条由 Coordinator 在运行时从目标生成的**动态工作流（dynamic workflow）**。

运行时负责依赖调度、并行执行、Agent 间上下文共享和可审查结果输出。产品定位与已知用户见[项目首页](https://github.com/open-multi-agent/open-multi-agent/blob/main/README_zh.md)。

## 目录

[快速开始](#快速开始) · [执行模式](#执行模式) · [调度](#调度) · [核心能力](#核心能力) · [架构](#架构) · [示例](#示例) · [Provider](#provider) · [生产配置](#生产配置) · [文档](#文档)

## 快速开始

要求 Node.js 22 或更高版本。生产环境请使用仍处于维护期的 Node.js LTS 版本。
一条命令初始化并运行 starter：

```bash
npm create oma-app@latest my-oma
```

在交互式终端中，脚手架会选择 starter 与 Cloud/Ollama runtime、安装依赖，然后运行确定性 Demo 并生成离线 Dashboard。Demo 使用预置模型响应，不需要 API Key，也不会发起模型请求；OMA 编排仍在本地真实运行。使用 `--no-install` 可仅生成文件，使用 `--no-run` 可安装但不启动 Demo。

若要集成到现有后端：

```bash
npm install @open-multi-agent/core
```

如需通过 `provider: 'anthropic'` 使用 Claude，还需执行 `npm install @anthropic-ai/sdk`。

```typescript
import { OpenMultiAgent } from '@open-multi-agent/core'

const model = process.env.OMA_MODEL ?? 'gpt-5.4'

const orchestrator = new OpenMultiAgent({ defaultProvider: 'openai', defaultModel: model })

const team = orchestrator.createTeam('research-team', {
  name: 'research-team',
  agents: [
    { name: 'researcher', systemPrompt: 'Find the relevant facts.' },
    { name: 'analyst', systemPrompt: 'Compare evidence and identify tradeoffs.' },
  ],
})

// Recommend 等 Research 做完才开始，并拿到它的输出。
const result = await orchestrator.runTasks(team, [
  { title: 'Research', assignee: 'researcher', description: 'Compare three job queues for Node.js.' },
  { title: 'Recommend', assignee: 'analyst', description: 'Recommend one and say why.', dependsOn: ['Research'] },
])

for (const task of result.tasks ?? []) {
  console.log(`[${task.status}] ${task.title} → ${task.assignee}`)
}
// [completed] Research → researcher
// [completed] Recommend → analyst

console.log(result.agentResults.get('analyst')?.output)
```

该示例需要设置 `OPENAI_API_KEY`。其他云端或本地模型见 [Provider](#provider)。

某一步失败时，依赖它的步骤不会执行。执行顺序、重试，以及每一步能拿到什么，见[任务调度](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/task-scheduling.md)。

## 执行模式

| 模式 | 方法 | 适用场景 | 示例 |
|------|------|----------|------|
| 单智能体 | `runAgent()` | 一个智能体，一个提示词，最简入口 | [`basics/single-agent`](examples/basics/single-agent.ts) |
| 自动编排团队 | `runTeam()` | 给一个目标，框架自动规划和执行 | [`basics/team-collaboration`](examples/basics/team-collaboration.ts) |
| 显式任务管线 | `runTasks()` | 你自己定义任务图和分配 | [`basics/task-pipeline`](examples/basics/task-pipeline.ts) |

用 `planOnly` 在执行前审查生成的任务图，再通过 `createPlanArtifact()` 和 `runFromPlan()` 回放。当一个答案需要额外把关时，`runConsensus()` 提供 proposer→judge 校验循环。

### 结构化单 Agent 输入

`Agent.run()`、`Agent.stream()` 与 `OpenMultiAgent.runAgent()` 除了原有字符串形式，也接受完整的 `LLMMessage[]`，用于传入应用自有对话历史或图片等内容块。结构化输入会经过校验和防御性复制；Process 和 ACP backend 仍只接受字符串，遇到结构化参数会明确拒绝，不会静默丢弃历史或图片。复制、hook 与外部 backend 的完整语义见[结构化 Agent 输入](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/structured-input.md)，可运行示例见 [`basics/structured-input`](examples/basics/structured-input.ts)。

需要由框架管理多轮历史时，`Agent.prompt(input, runOptions?)` 可以为每个顺序执行的轮次单独传入取消信号和追踪上下文，同时保留轮次之间的对话。同一个 `Agent` 上的 `prompt()` 不应并发执行，详见 [`Agent.prompt()` 边界](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/structured-input.md#api-boundaries)。

### 执行路由

`runTeam()` 默认使用确定性路由，不产生额外模型调用。较短的目标可能不做规划，直接交给一个 Agent；要始终先规划，调用 `runTeam(team, goal, { mode: 'team' })`。设置 `executionRouting: { strategy: 'hybrid' }` 后，Team 决策仍由确定性 Router 保留，只有 Single 候选会交给一次无工具调用的 `TaskProfiler`，结果通过 `routingDecision` 与 `semanticRoutingAssessment` 暴露。Profiler 会依次回退到 Coordinator adapter 和 Orchestrator 默认 Provider，因此即使每个 worker 都有独立 adapter 也可能产生默认 Provider 调用。该 Provider 边界与完整的优先级规则见[执行路由](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/execution-routing.md)；[模型路由](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/model-routing.md)负责选择该拓扑内使用的模型。

### 声明式治理角色

通过 `governanceIntent: 'required'`、`requiredRoles` 与 `requiredOrder` 声明必须参与的角色和执行顺序。应用必须单独检查 `governanceConclusion`，运行成功并不代表治理要求已满足。[配置与示例](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/tool-configuration.md#declared-governance-roles-in-runteam)

## 调度

在 `OpenMultiAgent` 上设置 `schedulingStrategy`，可以选择如何把未分配的任务映射给 Agent。该配置同时适用于 Coordinator 生成的 `runTeam()` 计划，以及显式或恢复的任务队列。已有显式 `assignee` 的任务会保留原分配。

任务 DAG 按事件驱动执行：下游任务在依赖满足时立即启动，不等待同一 ready
set 中无关的任务；依赖输出以任务级结果和经校验的结构化交接传给下游任务。

```typescript
const orchestrator = new OpenMultiAgent({
  schedulingStrategy: 'composite',
  schedulingWeights: { fit: 0.7, load: 0.3 },
})
```

| 策略 | 分配行为 | 适用场景 |
|------|----------|----------|
| `dependency-first`（默认） | 优先分配能解锁最多下游工作的任务，并在合格 Agent 中轮转选择 | 任务图存在明确依赖关系 |
| `round-robin` | 按队列顺序在合格 Agent 中轮转分配 | Agent 能力可以互换 |
| `least-busy` | 选择当前活跃任务或本批新分配任务最少的合格 Agent | 任务耗时差异较大，需要负载均衡 |
| `capability-match` | 先过滤显式任务要求，再优先匹配声明的能力标签，最后使用兼容的关键词亲和度 | 任务或 Agent 声明了有区分度的要求/能力 |
| `composite` | 按阻塞的下游任务数排列任务，再在合格 Agent 中综合选择匹配度与可用容量最优者 | 需要在一次决策中同时考虑关键度、能力匹配与当前负载 |

Agent 可声明 `description`、`capabilities`、`costTier` 与 `latencyClass`，任务可通过 `requires` 声明硬约束；任何策略无法满足这些约束时，都会在 worker 执行前失败。权重语义、负载归一化、`strictAssignees`，以及 `NO_ELIGIBLE_AGENT` 与 `INVALID_ASSIGNEE` 两种失败模式见[任务调度与派发](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/task-scheduling.md)。

## 核心能力

| 能力 | 说明 |
|------|------|
| **动态编排** | 运行时目标拆解、依赖调度、并行分支、可配置分配、任务级结果与交接、可选的 worker 团队上下文注入（`revealCoordinator`）和最终合成。 |
| **模型与推理** | 混用内置、OpenAI 兼容、AI SDK 或本地模型；单个 `thinking` 配置映射到各 provider 的原生推理设置，按阶段路由，并仅在显式开启时保留推理内容。 |
| **工具与委派** | 内置工具默认拒绝；自定义工具、MCP 和受保护的 `delegate_to_agent` 按需开启；后果性工具出现在未声明治理的运行中时会被标记以供确认。 |
| **可控输出** | 发送文本或结构化单 Agent 输入，按 Agent 流式输出、Zod 校验，可审批或持久化挂起计划、任务轮次、单任务派发与工具调用，用 `beforeRun` / `afterRun` 改写消息/提示词或后处理结果，以及 `AbortSignal` 取消。 |
| **评测** | 对 EvalSet 做版本管理，运行参考 scorer，用离线报告把关 CI，持久化结果，或尽力而为地抽样生产运行。 |
| **记忆与恢复** | 共享记忆可插拔；checkpoint 可在不重复已完成任务的前提下恢复运行。 |
| **可观测性** | 无需托管服务即可使用稳定运行标识、trace、执行回执、脱敏、TraceStore 和离线 DAG/Waterfall Viewer。 |
| **外部 Agent** | ACP 和进程后端让编码 CLI 加入团队，OMA 继续管理调度、记忆和预算；逐次工具 gate、文件沙箱与 LLM 出网策略不覆盖这类外部后端。 |

## 架构

```text
目标或显式任务
         |
         v
Coordinator -> 任务 DAG -> Scheduler -> AgentPool
                    |                       |-- LLM adapter
                    |                       `-- 工具 / 外部后端
                    |
                    |-- SharedMemory / checkpoint
                    |-- TraceRecord -> TraceStore / Run Viewer / OTel
                    `-- 结果 -> 评测（离线 / 抽样，仅观察）
```

默认情况下，Coordinator 只负责产生一次计划，Scheduler 负责执行顺序。当任务结果需要修改任务图中尚未执行的部分时，应用可以选择启用仅追加式自适应恢复。Agent 通过记忆共享结果，checkpoint 与 trace 分别形成恢复和可观测路径。评测只观察已完成的结果，不会改变它们。详细契约见下方各子系统指南。

## 示例

从与目标行为最接近的示例开始：

| 目标 | 示例 |
|---|---|
| 发送图片内容块与应用自有历史 | [`basics/structured-input`](examples/basics/structured-input.ts) |
| 查看 Coordinator 规划 | [`basics/team-collaboration`](examples/basics/team-collaboration.ts) |
| 构建显式 DAG | [`cookbook/contract-review-dag`](examples/cookbook/contract-review-dag.ts) |
| 观察事件驱动 DAG 派发 | [`patterns/event-driven-dag`](examples/patterns/event-driven-dag.ts) |
| 校验结构化输出 | [`patterns/structured-output`](examples/patterns/structured-output.ts) |
| Agent 之间委派 | [`patterns/agent-handoff`](examples/patterns/agent-handoff.ts) |
| 回放固定计划 | [`patterns/plan-replay`](examples/patterns/plan-replay.ts) |
| 挂起并恢复审批 | [`patterns/durable-approval`](examples/patterns/durable-approval.ts) |
| 嵌入真实后端 | [`integrations/express-customer-support`](examples/integrations/express-customer-support/) |
| 导出离线 trace Viewer | [`integrations/observability-v2/run-viewer`](examples/integrations/observability-v2/run-viewer.ts) |

[示例索引](examples/README.md)收录全部可运行示例，覆盖 basics、cookbook 流程、patterns、Provider 和 integrations。

## Provider

只需修改 `provider`、`model` 和凭证，agent 配置结构保持不变。

| 接入方式 | 适用范围 |
|---|---|
| 内置 | OpenAI、Azure OpenAI、Copilot、Grok、NVIDIA、Venice、Fluence、DeepSeek、Doubao、Hunyuan、MiniMax、MiMo、Qiniu |
| 可选 peer | Anthropic（`@anthropic-ai/sdk`）、Gemini（`@google/genai`）和 Bedrock（`@aws-sdk/client-bedrock-runtime`） |
| OpenAI 兼容 | 设置 `provider: 'openai'` + `baseURL`，接入 Ollama、vLLM、LM Studio、OpenRouter、Groq、Mistral、Kimi、Qwen、Zhipu |
| AI SDK | 通过 `AISdkAdapter`、`ai` 和所选 `@ai-sdk/*` provider 接入（AI SDK 7 需 Node.js 22+） |

可选集成只在使用时加载：core 唯一的运行时依赖是 `openai`；`zod` 是必需的 peer，支持 Zod 3.25 及以上或 Zod 4.6.6 及以上；其余 SDK 都是按需懒加载的可选 peer，OpenTelemetry 完全归属 `@open-multi-agent/otel`。依赖变更按实际价值与安全、体积、维护、兼容成本权衡，不设固定数量上限。

图像生成与编辑使用独立的接口：`runImage()` 按顺序尝试一组图像模型，支持单模型重试、降级、出图校验，并为每次服务商调用留存记录；内置 OpenAI Images API、OpenRouter、火山方舟 Seedream 与 Black Forest Labs 的原生 adapter；`createImageTool()`（实验性）可将其封装为工具，由模型自行决定何时生成或编辑图像。详见[图像生成](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/image-generation.md)。

凭证、模型、AI SDK 桥接、推理设置、MCP、本地端点配置、自托管部署，以及出网管控的确切生效边界，见 [Provider](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/providers.md)、[框架级 LLM 出网策略](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/egress-policy.md)、[自托管与数据驻留](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/self-hosting.md)和[工具配置](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/tool-configuration.md)。

**Provider 赞助商**

支持 `open-multi-agent` 的付费赞助商。赞助不影响技术决策与模型推荐。

- **[UCloud 优刻得 AstraFlow 星图](https://www.ucloud.cn/site/active/astraflow-credit?cps_code=LyLlI8XCg8zGRhcJOJU2g8&ytag=geo_waituo_multiagent)**：模型 API 聚合平台，覆盖 DeepSeek、Kimi、通义千问、GLM 等 200+ 模型，以及 MiniMax、Seedance 等视频生成模型，提供 OpenAI 兼容接口。新用户经此链接注册并完成实名认证，可领 25 元算力金。见 [UCloud AstraFlow 接入指南](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/providers-astraflow_zh.md)。
- **[Atlas Cloud](https://www.atlascloud.ai/console/coding-plan)**：全模态 AI 推理平台，单一 API 打通视频、图像与 LLM，覆盖 300+ 精选模型。$5 credit 兑换码面向 OMA 用户开放，先到先得。见 [Atlas Cloud 接入指南](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/providers-atlascloud_zh.md)。

## 生产配置

| 目标 | 配置 |
|---|---|
| 限定工作量 | `maxTurns`、`timeoutMs`、`callTimeoutMs`、`contextStrategy`、[`loopDetection`](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/budgets-and-limits.md) |
| 控制成本 | `maxTokenBudget`；`maxCostBudget` + 应用自有 `estimateCost` |
| 限制工具 | `tools` / `toolPreset`、`cwd` / `defaultCwd`、工具输出上限 |
| 故障恢复 | 任务重试、checkpoint、`restore()` 与可选的自适应计划修复 |
| 跨 worker 归属 | 可选 [`runStore`](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/run-store.md)：单一执行租约、带 fencing 的 checkpoint 写入、持久化生命周期 |
| 人工把关 | `planOnly`、同步审批回调或[持久化审批 gate](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/durable-approvals.md)；审批界面与传递通道由应用自行实现 |
| 统一观测 | Trace sink、TraceStore、执行回执、Run Viewer，或可选 OTel adapter |

预算检查发生在 turn 和任务边界，因此单次运行最多可能超出一个模型 turn，不是分厘精确的截停。`estimateCost` 收到每次调用的 token 用量，以及 agent、生效的 `model`、`provider`、阶段和 `taskId`；价格表由应用自己维护。全部上限、各自的检查时机，以及触发后的行为见[预算与限制](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/budgets-and-limits.md)。

内置工具默认拒绝，且每个对模型可见的工具结果都会发送给你的模型 provider，读取与执行权限应审慎授予。工具可通过 `modelOutput` 将应用自有数据与发送给模型的文本、图片或文件内容分开；完整契约见[工具配置指南](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/tool-configuration.md#rich-image-and-file-results)。文件工具受配置的 `cwd` 限制；`bash` 一旦授权便不受该沙箱约束。其执行目标可通过 [`ShellExecutor`](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/sandbox-and-shell.md#shell-executors) 替换，而默认的 `LocalShellExecutor` 保持宿主执行，本身不构成安全边界。trace、shell 输出和 Viewer payload 默认自动脱敏，但结果消息与 checkpoint 属于各自独立的持久化边界。

### 可观测性

Core 已提供运行标识、trace sink、执行回执、可查询的内存/文件存储和离线 Run Viewer，足以完成本地排障、审计留档与运行后分析，无需安装 OpenTelemetry。

[`@open-multi-agent/otel`](https://github.com/open-multi-agent/open-multi-agent/blob/main/packages/otel/README.md) 是面向已有集中式 OpenTelemetry 平台团队的**可选集成**。它把 OMA trace 转成标准 OTel span，让多 agent 运行接入统一监控、告警和故障处理流程。应用负责 provider 及其生命周期；telemetry 故障不会改变业务运行结果。

详见[可观测性指南](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/observability.md)与[迁移指南](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/observability-migration.md)。

<p align="center">
  <img src="https://raw.githubusercontent.com/open-multi-agent/open-multi-agent/main/.github/brand/demo-dashboard-hero.gif" alt="OMA Run Viewer 回放真实多智能体运行：任务 DAG 与 span 瀑布双视图，展示每个任务的状态、负责人、token 与工具调用" width="960" height="540" loading="lazy">
</p>
<p align="center"><em>内置离线 Run Viewer 基于 trace store 回放一次真实运行：任务 DAG、span 瀑布与逐任务证据，不依赖任何托管服务。</em></p>

### Run store 与执行租约

多个 worker 可能恢复同一次运行时，启用 `runStore`，通过执行租约与受保护的 checkpoint 写入协调运行归属。应用也可以在 worker 外取消或恢复运行；该功能默认关闭。[使用指南](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/run-store.md)

### 运行事件日志

启用运行日志，保存模型输入、工具结果与上下文改写，便于排查长时间运行的问题。`verifyRun()` 离线检查记录的来源与内容一致性；恢复时可在 checkpoint 基础上回放兼容的后续事件。该功能默认关闭，校验不证明日志未被篡改。[使用指南](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/run-journal.md)

## 文档

| 主题 | 指南 |
|---|---|
| 构建 agent | [Provider](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/providers.md)、[结构化输入](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/structured-input.md)、[结构化输出](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/structured-output.md)、[工具](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/tool-configuration.md)、[沙箱与 shell 执行](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/sandbox-and-shell.md)、[MCP](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/mcp.md)、[上下文](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/context-management.md) |
| 稳定运行 | [评测](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/evaluation.md)、[CI 中的评测](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/evaluation-ci.md)、[Checkpoint & resume](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/checkpoint.md)、[Run store 与执行租约](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/run-store.md)、[持久化审批](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/durable-approvals.md)、[自适应恢复](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/adaptive-recovery.md)、[执行路由](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/execution-routing.md)、[模型路由](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/model-routing.md)、[Consensus](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/consensus.md)、[错误](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/errors.md) |
| 控制流程 | [Coordinator](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/coordinator.md)、[计划预览与回放](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/plan-replay.md)、[共享记忆](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/shared-memory.md)、[Hook 与回调](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/hooks-and-callbacks.md)、[流式输出](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/streaming.md)、[预算与限制](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/budgets-and-limits.md)、[外部 agent](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/external-agents.md) |
| 生产运维 | [可观测性](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/observability.md)、[Run Viewer](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/run-viewer.md)、[CLI](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/cli.md)、[生产检查清单](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/production-checklist.md)、[术语表](https://github.com/open-multi-agent/open-multi-agent/blob/main/docs/glossary.md)、[生产示例](examples/production/README.md) |

## 参与贡献

欢迎 Issue 和 PR。生产示例请遵循[收录标准](examples/production/README.md)；代码改动请阅读[贡献指南](https://github.com/open-multi-agent/open-multi-agent/blob/main/.github/CONTRIBUTING.md)。

## 贡献者

<a href="https://github.com/open-multi-agent/open-multi-agent/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=open-multi-agent/open-multi-agent&max=100" />
</a>

按领域展开的逐人致谢见 [CONTRIBUTORS.md](https://github.com/open-multi-agent/open-multi-agent/blob/main/CONTRIBUTORS.md)。

## 许可证

MIT

由[深圳元定义科技有限公司（YuanASI）](https://yuanasi.com/?utm_source=github&utm_medium=package_readme&utm_campaign=open_multi_agent)维护。
