import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { importProviderModule } from '../src/llm/adapter.js'

const INSTALL_HINT = 'Install it with: npm install @anthropic-ai/sdk'

function moduleNotFound(message: string, code = 'ERR_MODULE_NOT_FOUND'): Error {
  return Object.assign(new Error(message), { code })
}

describe('importProviderModule', () => {
  it('returns the module when it loads', async () => {
    const mod = { AnthropicAdapter: class {} }
    await expect(importProviderModule('anthropic', '@anthropic-ai/sdk', async () => mod)).resolves.toBe(mod)
  })

  it.each([
    ['ESM', "Cannot find package '@anthropic-ai/sdk' imported from /app/node_modules/@open-multi-agent/core/dist/llm/anthropic.js", 'ERR_MODULE_NOT_FOUND'],
    ['CommonJS', "Cannot find module '@anthropic-ai/sdk'\nRequire stack:\n- /app/index.js", 'MODULE_NOT_FOUND'],
  ])('turns a missing SDK (%s resolution) into an actionable error', async (_label, message, code) => {
    const original = moduleNotFound(message, code)
    const err = await importProviderModule('anthropic', '@anthropic-ai/sdk', () => Promise.reject(original))
      .then(() => undefined, (e: unknown) => e)

    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe(
      "The 'anthropic' provider requires the optional peer dependency '@anthropic-ai/sdk', " +
        `which is not installed. ${INSTALL_HINT}`,
    )
    expect((err as Error).cause).toBe(original)
  })

  it('rethrows a missing transitive dependency of the SDK unchanged', async () => {
    const original = moduleNotFound(
      "Cannot find package 'json-schema-to-ts' imported from /app/node_modules/@anthropic-ai/sdk/index.mjs",
    )
    await expect(
      importProviderModule('anthropic', '@anthropic-ai/sdk', () => Promise.reject(original)),
    ).rejects.toBe(original)
  })

  it('rethrows unrelated load failures unchanged', async () => {
    const original = new SyntaxError('Unexpected token')
    await expect(
      importProviderModule('anthropic', '@anthropic-ai/sdk', () => Promise.reject(original)),
    ).rejects.toBe(original)
  })
})

// Runs the real Node module resolver with `@anthropic-ai/sdk` made unresolvable,
// so the error under test is the one Node itself raises, not a vitest mock.
describe('without @anthropic-ai/sdk installed', () => {
  const packageRoot = fileURLToPath(new URL('..', import.meta.url))
  const hideSdkHook = [
    'export async function resolve(specifier, context, next) {',
    "  if (specifier === '@anthropic-ai/sdk' || specifier.startsWith('@anthropic-ai/sdk/')) {",
    "    return next(specifier, { ...context, parentURL: 'file:///nonexistent/oma-test.mjs' })",
    '  }',
    '  return next(specifier, context)',
    '}',
  ].join('\n')
  const registerHook =
    `import { register } from 'node:module'; ` +
    `register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(hideSdkHook)}`)});`

  function runWithoutSdk(script: string): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(
      process.execPath,
      [
        '--import', 'tsx',
        '--import', `data:text/javascript,${encodeURIComponent(registerHook)}`,
        '--input-type=module',
        '-e', script,
      ],
      { cwd: packageRoot, encoding: 'utf8', env: { ...process.env, ANTHROPIC_API_KEY: '' } },
    )
    return { status: result.status, stdout: result.stdout, stderr: result.stderr }
  }

  it('loads the root entry, builds an openai agent adapter, and explains the anthropic failure', () => {
    const script = `
      const core = await import('./src/index.ts')
      const { createAdapter } = await import('./src/llm/adapter.ts')
      const openai = await createAdapter('openai', 'sk-test')
      let anthropicError
      try { await createAdapter('anthropic', 'sk-ant-test') } catch (e) { anthropicError = e }
      console.log(JSON.stringify({
        hasOpenMultiAgent: typeof core.OpenMultiAgent === 'function',
        openaiName: openai.name,
        message: anthropicError?.message,
        causeCode: anthropicError?.cause?.code,
      }))
    `
    const { status, stdout, stderr } = runWithoutSdk(script)
    expect(stderr).not.toMatch(/Error/)
    expect(status).toBe(0)

    const out = JSON.parse(stdout.trim().split('\n').at(-1)!) as Record<string, unknown>
    expect(out).toEqual({
      hasOpenMultiAgent: true,
      openaiName: 'openai',
      message:
        "The 'anthropic' provider requires the optional peer dependency '@anthropic-ai/sdk', " +
        `which is not installed. ${INSTALL_HINT}`,
      causeCode: 'ERR_MODULE_NOT_FOUND',
    })
  }, 60_000)
})
