import { getJson } from './http'

/** This build's version, from package.json at build time. */
export const APP_VERSION: string = __OMA_PROJECTS_VERSION__

/** A newer release, when there is one. Downloads come from GitHub Releases. */
export interface UpdateCheck {
  readonly latest: { readonly version: string; readonly url: string } | null
}

export function checkForUpdate(signal?: AbortSignal): Promise<UpdateCheck> {
  return getJson<UpdateCheck>('/api/update', signal)
}
