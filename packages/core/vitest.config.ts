import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Many tests start programs or wait for the disk, and a busy machine needs more
    // than the default of 5 seconds.
    testTimeout: 20_000,
    coverage: {
      include: ['src/**'],
      reporter: ['text', 'html', 'lcov', 'json'],
      thresholds: {
        statements: 87,
        branches: 84,
        functions: 93,
        lines: 87,
      },
    },
    exclude: [
      ...configDefaults.exclude,
      // Local agent worktrees can contain stale test copies and should never
      // affect the repository's test result.
      '**/.claude/**',
      // E2E tests require API keys — run with: npm run test:e2e
      ...(process.env['RUN_E2E'] ? [] : ['tests/e2e/**']),
      // They start and kill programs for most of a minute. CI runs them in a step of
      // their own, so that they do not hold up the others.
      ...(process.env['OMA_KILLS_APART'] ? ['tests/session-kills*'] : []),
    ],
  },
})
