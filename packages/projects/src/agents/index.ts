export { AGENT_IDS, AGENTS, isAgentId } from './catalog.js'
export type { AgentDefinition, AgentId } from './catalog.js'
export { testAgentConnection } from './connection.js'
export type { ConnectionTestOptions } from './connection.js'
export { detectAgent } from './detect.js'
export type { DetectOptions } from './detect.js'
export { findExecutable, nodeDiscoveryFs, searchDirs } from './discovery.js'
export type { AgentExecutable, DiscoveryFs, DiscoveryOptions, DiscoveryResult, ExecutableSource, SearchDir } from './discovery.js'
export { agentEnv, agentInvocation, stopProcessTree } from './probe.js'
export { AgentRegistry, AgentUnavailableError, pickDefaultAgent } from './registry.js'
export type { AgentRegistryOptions, AgentsOverview, ConnectionTestResponse } from './registry.js'
export { composeStatus } from './status.js'
export type {
  AgentDetection,
  AgentState,
  AgentStatus,
  ConnectionOutcome,
  ConnectionTestResult,
  LoginMethod,
  LoginState,
  NextStep,
} from './status.js'
