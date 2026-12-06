export interface ProjectListResponse {
  readonly root: string
  readonly projects: readonly { readonly id: string; readonly name: string }[]
  readonly unreadable: readonly string[]
}

export async function listProjects(signal?: AbortSignal): Promise<ProjectListResponse> {
  const response = await fetch('/api/projects', { signal })
  if (!response.ok) throw new Error(`GET /api/projects returned ${response.status}`)
  return (await response.json()) as ProjectListResponse
}
