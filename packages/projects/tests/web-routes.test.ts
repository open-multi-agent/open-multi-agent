import { describe, expect, it } from 'vitest'
import { collectRoutes, pageRoutes, type RouteModule } from '../web/src/app/routes.js'

const Screen = () => null

describe('collectRoutes', () => {
  it('keeps every route from every screen module', () => {
    const modules: Record<string, RouteModule> = {
      '../pages/a/routes.ts': { routes: [{ path: '/a', component: Screen }] },
      '../pages/b/routes.ts': { routes: [{ path: '/b', component: Screen, layout: 'bare' }, { path: '/b/:id', component: Screen }] },
    }
    expect(collectRoutes(modules).map((route) => [route.path, route.layout ?? 'app'])).toEqual([
      ['/a', 'app'],
      ['/b', 'bare'],
      ['/b/:id', 'app'],
    ])
  })

  it('rejects a path two screens claim, naming both files', () => {
    const modules: Record<string, RouteModule> = {
      '../pages/a/routes.ts': { routes: [{ path: '/same', component: Screen }] },
      '../pages/b/routes.ts': { routes: [{ path: '/same', component: Screen }] },
    }
    expect(() => collectRoutes(modules)).toThrow('../pages/b/routes.ts: route path "/same" is already used by ../pages/a/routes.ts.')
  })

  it('rejects a path that does not start with a slash', () => {
    expect(() => collectRoutes({ 'x.ts': { routes: [{ path: 'home', component: Screen }] } })).toThrow('must start with "/"')
  })
})

describe('pageRoutes', () => {
  it('finds the screens under web/src/pages, including the home screen', () => {
    expect(pageRoutes.map((route) => route.path)).toContain('/')
  })
})
