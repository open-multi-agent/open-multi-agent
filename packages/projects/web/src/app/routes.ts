/// <reference types="vite/client" />
import type { ComponentType } from 'react'

/**
 * One screen of the app. Each screen folder under `src/pages/` exports its
 * screens from a `routes.ts`, and the app picks every such file up on its own,
 * so adding a screen never edits a shared file.
 */
export interface PageRoute {
  /** A wouter path pattern, such as `/projects/:id`. Read the parameters with `useParams()`. */
  readonly path: string
  readonly component: ComponentType
  /** `app` (default) puts the screen beside the sidebar; `bare` gives it the whole window, as onboarding does. */
  readonly layout?: 'app' | 'bare'
}

export interface RouteModule {
  readonly routes: readonly PageRoute[]
}

/** Collect routes from every module and reject a path that two screens claim. */
export function collectRoutes(modules: Readonly<Record<string, RouteModule>>): readonly PageRoute[] {
  const seen = new Map<string, string>()
  const routes: PageRoute[] = []
  for (const [file, module] of Object.entries(modules)) {
    for (const route of module.routes) {
      if (!route.path.startsWith('/')) throw new Error(`${file}: route path "${route.path}" must start with "/".`)
      const owner = seen.get(route.path)
      if (owner !== undefined) throw new Error(`${file}: route path "${route.path}" is already used by ${owner}.`)
      seen.set(route.path, file)
      routes.push(route)
    }
  }
  return routes
}

export const pageRoutes: readonly PageRoute[] = collectRoutes(import.meta.glob<RouteModule>('../pages/*/routes.ts', { eager: true }))
