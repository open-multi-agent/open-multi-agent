import { afterEach, describe, expect, it, vi } from 'vitest'
import { GitHubApiClient } from '../src/github.js'

interface Captured {
  url: string
  init: RequestInit | undefined
}

function stubFetch(status: number, body: unknown): Captured[] {
  const captured: Captured[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    captured.push({ url, init })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  })
  return captured
}

const authors = (nodes: unknown) => ({ data: { repository: { object: { authors: { nodes } } } } })

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('co-author login lookup', () => {
  it('asks GraphQL for the commit authors and matches the address case-insensitively', async () => {
    const captured = stubFetch(200, authors([
      { email: 'jack@yuanasi.com', user: { login: 'JackChen-me' } },
      { email: 'MSingh@DealMeridian.com', user: { login: 'bardrop' } },
    ]))
    const client = new GitHubApiClient('open-multi-agent/open-multi-agent', 'token')

    await expect(client.getCommitCoAuthorLogin('a'.repeat(40), 'msingh@dealmeridian.com')).resolves.toBe('bardrop')

    expect(captured).toHaveLength(1)
    expect(captured[0]?.url).toBe('https://api.github.com/graphql')
    expect(captured[0]?.init?.method).toBe('POST')
    const request = JSON.parse(String(captured[0]?.init?.body)) as { query: string; variables: unknown }
    expect(request.query).toContain('authors(first: 100)')
    expect(request.variables).toEqual({ owner: 'open-multi-agent', name: 'open-multi-agent', oid: 'a'.repeat(40) })
  })

  it('returns null when no account claims the address or the commit is unknown', async () => {
    const client = new GitHubApiClient('open-multi-agent/open-multi-agent', 'token')

    stubFetch(200, authors([{ email: 'typo@outlook.com', user: null }]))
    await expect(client.getCommitCoAuthorLogin('a'.repeat(40), 'typo@outlook.com')).resolves.toBeNull()

    stubFetch(200, authors([{ email: 'someone-else@example.com', user: { login: 'someone-else' } }]))
    await expect(client.getCommitCoAuthorLogin('a'.repeat(40), 'ada@example.com')).resolves.toBeNull()

    stubFetch(200, { data: { repository: { object: null } } })
    await expect(client.getCommitCoAuthorLogin('0'.repeat(40), 'ada@example.com')).resolves.toBeNull()
  })

  it('throws on GraphQL errors and HTTP failures so the caller can fall back', async () => {
    const client = new GitHubApiClient('open-multi-agent/open-multi-agent', 'token')

    stubFetch(200, { errors: [{ message: 'Resource not accessible by integration' }] })
    await expect(client.getCommitCoAuthorLogin('a'.repeat(40), 'ada@example.com'))
      .rejects.toThrow(/GitHub GraphQL: Resource not accessible by integration/)

    stubFetch(502, { message: 'Bad Gateway' })
    await expect(client.getCommitCoAuthorLogin('a'.repeat(40), 'ada@example.com')).rejects.toThrow(/GitHub API 502/)
  })

  it('uses the Enterprise Server GraphQL endpoint beside its REST base', async () => {
    const captured = stubFetch(200, authors([]))
    const client = new GitHubApiClient('org/repo', 'token', 'https://ghe.example.com/api/v3')

    await client.getCommitCoAuthorLogin('a'.repeat(40), 'ada@example.com')

    expect(captured[0]?.url).toBe('https://ghe.example.com/api/graphql')
  })
})
