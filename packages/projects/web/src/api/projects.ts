import { getJson } from './http'

/** One entry of `GET /api/projects`; mirrors `ProjectSummary` in src/projects.ts. */
export interface ProjectSummary {
  readonly id: string
  readonly name: string
  readonly goal: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly folderName: string
  readonly dir: string
}

export interface ProjectListResponse {
  readonly root: string
  readonly projects: readonly ProjectSummary[]
  readonly unreadable: readonly string[]
}

export function listProjects(signal?: AbortSignal): Promise<ProjectListResponse> {
  return getJson<ProjectListResponse>('/api/projects', signal)
}
