/**
 * What `@open-multi-agent/core/next` gives to whoever installs the package: the
 * few values, every type that is needed to write them down, and nothing that
 * needs SQLite before somebody names a file.
 */

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, normalize, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import * as next from '../src/next.js'
import { agentFor, answer, atRest, startModel, use } from './helpers/session-kit.js'

const SRC = fileURLToPath(new URL('../src/', import.meta.url))

it('has one class, one error, and one function, and no store', () => {
  expect(Object.keys(next).sort()).toEqual(['OpenMultiAgent', 'SessionError', 'defineTool'])
})

describe('the types', () => {
  let program: ts.Program
  beforeAll(() => {
    program = ts.createProgram([`${SRC}next.ts`, `${SRC}index.ts`], {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true, skipLibCheck: true, declaration: true, emitDeclarationOnly: true, rootDir: SRC, outDir: '/out',
    })
  }, 60_000)

  it('can all be named, here or from the main entry point', () => {
    const checker = program.getTypeChecker()
    const exportsOf = (file: string): ts.Symbol[] =>
      checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(`${SRC}${file}`)!)!)
    const real = (symbol: ts.Symbol): ts.Symbol =>
      symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
    const named = new Set([...exportsOf('next.ts'), ...exportsOf('index.ts')].map(real))

    const missing = new Set<string>()
    const seen = new Set<ts.Symbol>()
    const visit = (symbol: ts.Symbol): void => {
      if (seen.has(symbol)) return
      seen.add(symbol)
      for (const declaration of symbol.declarations ?? []) {
        if (!declaration.getSourceFile().fileName.startsWith(`${SRC}session/`)) continue
        // How it is done is nobody's business, and neither is what only tests use.
        const walk = (node: ts.Node): void => {
          if (ts.isBlock(node) || (ts.isClassElement(node) && node.name && ts.isPrivateIdentifier(node.name))) return
          if (ts.isConstructorDeclaration(node)) return
          if (ts.isTypeReferenceNode(node)) {
            const found = checker.getSymbolAtLocation(ts.isQualifiedName(node.typeName) ? node.typeName.left : node.typeName)
            const target = found && real(found)
            const from = target?.declarations?.[0]
            if (target && from && !ts.isTypeParameterDeclaration(from) && from.getSourceFile().fileName.startsWith(SRC)) {
              const exported = ts.getCombinedModifierFlags(from as ts.Declaration) & ts.ModifierFlags.Export
              if (exported && !named.has(target)) missing.add(target.name)
              visit(target)
            }
          }
          ts.forEachChild(node, walk)
        }
        walk(declaration)
      }
    }
    exportsOf('next.ts').map(real).forEach(visit)
    expect([...missing]).toEqual([])
    expect(seen.size).toBeGreaterThan(30)
  })

  it('do not need the types of SQLite, which an older @types/node does not have', () => {
    const written = new Map<string, string>()
    program.emit(undefined, (path, text) => written.set(normalize(path), text))
    const reached = new Set<string>()
    const packages = new Set<string>()
    const walk = (path: string): void => {
      if (reached.has(path)) return
      reached.add(path)
      const text = written.get(path)
      if (text === undefined) throw new Error(`${path} was not written`)
      for (const { fileName } of ts.preProcessFile(text).importedFiles) {
        if (fileName.startsWith('.')) walk(normalize(join(dirname(path), fileName.replace(/\.js$/, '.d.ts'))))
        else packages.add(fileName)
      }
    }
    walk(normalize('/out/next.d.ts'))
    expect([...reached].map((path) => relative('/out', path))).toContain(normalize('session/open-multi-agent.d.ts'))
    expect([...packages].filter((name) => !name.startsWith('zod'))).toEqual([])
  }, 60_000)
})

it('says nothing of SQLite to those who do not name a file', () => {
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href
  const script = `
    await import(${JSON.stringify(pathToFileURL(`${SRC}index.ts`).href)})
    const { OpenMultiAgent } = await import(${JSON.stringify(pathToFileURL(`${SRC}next.ts`).href)})
    const oma = new OpenMultiAgent()
    const chat = oma.openSession({ name: 'a', model: 'm', provider: 'anthropic', apiKey: 'k', fetch: async () => new Response('{}', { status: 401 }) })
    await chat.say('hello')
    await oma.close()
    console.log(process.moduleLoadList.some((name) => /sqlite/.test(name)))`
  // Both streams, because a warning goes to the other one.
  const { stdout, stderr } = spawnSync(process.execPath, ['--import', tsx, '--input-type=module', '-e', script], { encoding: 'utf8' })
  expect(stdout.trim()).toBe('false')
  expect(stderr).not.toMatch(/sqlite/i)
})

it('defineTool keeps what only sessions use, and takes the type of the input from its schema', async () => {
  const sent: unknown[] = []
  const send = next.defineTool({
    name: 'send', description: 'Sends a letter.', inputSchema: z.object({ to: z.string() }), repeatable: true,
    execute: async ({ to }) => ({ data: to.toUpperCase() }),
    carryOut: async (plan) => { sent.push(plan); return { data: 'sent' } },
    lookBack: async () => undefined,
  })
  expect(send).toMatchObject({ repeatable: true, carryOut: expect.any(Function), lookBack: expect.any(Function) })

  const model = await startModel((messages) => messages.length === 1 ? use(['send', { to: 'lin' }]) : answer('ok'))
  try {
    let heard!: (id: string) => void
    const asked = new Promise<string>((resolve) => { heard = resolve })
    const oma = new next.OpenMultiAgent({ onAsk: ({ id, state }) => { if (state === 'waiting') heard(id) } })
    const chat = oma.openSession(agentFor(model, { customTools: [send], onToolCall: () => ({ action: 'suspend', plan: { to: 'lin', body: 'hi' } }) }))
    await chat.say('write to lin')
    expect(await oma.approve(await asked)).toBe(true)
    await atRest(chat)
    expect(sent).toEqual([{ to: 'lin', body: 'hi' }])
    await oma.close()
  } finally {
    await model.close()
  }
})
