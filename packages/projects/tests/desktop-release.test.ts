import { describe, expect, it } from 'vitest'
import { checkForUpdate, compareVersions } from '../desktop/src/update.js'
import { signingPlan } from '../desktop/src/signing.js'

const now = () => new Date('2026-12-06T00:00:00Z')
const release = (tag: string, extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  html_url: `https://github.com/open-multi-agent/open-multi-agent/releases/tag/${tag}`,
  draft: false,
  prerelease: false,
  ...extra,
})

function fakeFetch(status: number, body: unknown): { fetch: typeof globalThis.fetch; urls: string[] } {
  const urls: string[] = []
  const fetch = (async (input: string | URL | Request) => {
    urls.push(String(input))
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof globalThis.fetch
  return { fetch, urls }
}

describe('desktop update check', () => {
  it('finds the newest desktop release among core releases, drafts, and prereleases', async () => {
    const { fetch, urls } = fakeFetch(200, [
      release('v1.20.0'),
      release('projects-v0.3.0', { draft: true }),
      release('projects-v0.2.1-beta.1', { prerelease: true }),
      release('projects-v0.2.0'),
      release('projects-v0.10.0'),
      release('projects-vnext'),
    ])
    const result = await checkForUpdate({ currentVersion: '0.2.0', fetch, now })
    expect(result).toEqual({
      status: 'available',
      currentVersion: '0.2.0',
      latestVersion: '0.10.0',
      releaseUrl: 'https://github.com/open-multi-agent/open-multi-agent/releases/tag/projects-v0.10.0',
      checkedAt: '2026-12-06T00:00:00.000Z',
    })
    expect(urls).toEqual(['https://api.github.com/repos/open-multi-agent/open-multi-agent/releases?per_page=50'])
  })

  it('says up to date when the running version is the newest', async () => {
    const { fetch } = fakeFetch(200, [release('projects-v0.2.0'), release('projects-v0.1.9')])
    const result = await checkForUpdate({ currentVersion: '0.2.0', fetch, now })
    expect(result.status).toBe('up_to_date')
    expect(result.latestVersion).toBe('0.2.0')
  })

  it('says up to date when no desktop release exists yet', async () => {
    const { fetch } = fakeFetch(200, [release('v1.20.0')])
    expect(await checkForUpdate({ currentVersion: '0.0.0', fetch, now })).toMatchObject({ status: 'up_to_date', latestVersion: null, releaseUrl: null })
  })

  it('ignores a release whose page is not on github.com', async () => {
    const { fetch } = fakeFetch(200, [release('projects-v9.0.0', { html_url: 'https://example.com/download' })])
    expect(await checkForUpdate({ currentVersion: '0.1.0', fetch, now })).toMatchObject({ status: 'up_to_date', latestVersion: null })
  })

  it('turns every failure into unknown instead of throwing', async () => {
    expect(await checkForUpdate({ currentVersion: '0.1.0', fetch: fakeFetch(403, { message: 'rate limited' }).fetch, now })).toMatchObject({
      status: 'unknown',
      latestVersion: null,
      error: 'GitHub answered 403.',
    })
    expect(await checkForUpdate({ currentVersion: '0.1.0', fetch: fakeFetch(200, { not: 'a list' }).fetch, now })).toMatchObject({ status: 'unknown' })
    const offline = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof globalThis.fetch
    expect(await checkForUpdate({ currentVersion: '0.1.0', fetch: offline, now })).toMatchObject({ status: 'unknown', error: 'fetch failed' })
  })

  it('gives up after the timeout', async () => {
    const hanging = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)))) as typeof globalThis.fetch
    const result = await checkForUpdate({ currentVersion: '0.1.0', fetch: hanging, now, timeoutMs: 20 })
    expect(result.status).toBe('unknown')
  })

  it('orders versions the semantic-version way', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0', '1.0.0-beta.2')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0-beta.10', '1.0.0-beta.2')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')).toBeLessThan(0)
    expect(compareVersions('1.0.0-rc.1', '1.0.0-beta.9')).toBeGreaterThan(0)
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0)
    expect(compareVersions('garbage', '0.0.1')).toBeLessThan(0)
  })
})

describe('desktop signing plan', () => {
  const certificate = { CSC_LINK: '/tmp/cert.p12', CSC_KEY_PASSWORD: 'x' }
  const notary = { APPLE_ID: 'a@example.com', APPLE_APP_SPECIFIC_PASSWORD: 'p', APPLE_TEAM_ID: 'T' }

  it('builds an unsigned development app and says which credentials are missing', () => {
    const plan = signingPlan({ CSC_KEY_PASSWORD: 'x' })
    expect(plan).toMatchObject({ sign: false, notarize: false })
    expect(plan.notes.join('\n')).toContain('CSC_LINK not set')
    expect(plan.notes.join('\n')).not.toContain('CSC_KEY_PASSWORD')
  })

  it('treats empty variables, as CI passes for absent secrets, as missing', () => {
    expect(signingPlan({ CSC_LINK: '', CSC_KEY_PASSWORD: '', APPLE_ID: '', APPLE_APP_SPECIFIC_PASSWORD: '', APPLE_TEAM_ID: '' })).toMatchObject({
      sign: false,
      notarize: false,
    })
  })

  it('signs without notarizing when only the certificate is there', () => {
    const plan = signingPlan({ ...certificate, APPLE_ID: 'a@example.com' })
    expect(plan).toMatchObject({ sign: true, notarize: false })
    expect(plan.notes.join('\n')).toContain('APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID not set')
  })

  it('signs and notarizes with every credential', () => {
    expect(signingPlan({ ...certificate, ...notary })).toMatchObject({ sign: true, notarize: true })
  })

  it('never notarizes without a certificate', () => {
    expect(signingPlan({ ...notary })).toMatchObject({ sign: false, notarize: false })
  })

  it('stays unsigned when asked to, credentials or not', () => {
    expect(signingPlan({ ...certificate, ...notary, OMA_DESKTOP_UNSIGNED: '1' })).toMatchObject({ sign: false, notarize: false })
  })
})
