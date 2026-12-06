import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const coreSource = (file: string) => fileURLToPath(new URL(`../core/src/${file}`, import.meta.url))

export default defineConfig({
  resolve: {
    alias: [
      // Tests run against core's sources, so they do not depend on core having been built first.
      { find: /^@open-multi-agent\/core\/process$/, replacement: coreSource('process.ts') },
      { find: /^@open-multi-agent\/core$/, replacement: coreSource('index.ts') },
      // Same alias as vite.config.ts, so tests can import web modules that use `@/`.
      { find: /^@\//, replacement: `${fileURLToPath(new URL('./web/src', import.meta.url))}/` },
    ],
  },
  test: {
    include: ['tests/**/*.test.ts'],
  },
})
