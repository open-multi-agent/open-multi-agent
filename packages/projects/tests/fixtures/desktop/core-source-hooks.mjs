// Resolve hooks for core-source.mjs. tsx's loader, registered first, compiles
// the TypeScript these hooks point at.
const coreSource = (file) => new URL(`../../../../core/src/${file}`, import.meta.url).href

const ALIASES = new Map([
  ['@open-multi-agent/core', coreSource('index.ts')],
  ['@open-multi-agent/core/process', coreSource('process.ts')],
])

export async function resolve(specifier, context, nextResolve) {
  return nextResolve(ALIASES.get(specifier) ?? specifier, context)
}
