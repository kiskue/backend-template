import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Each one loads the whole app. With one for every core, the tests would fill the memory of a normal PC.
    maxWorkers: Math.min(4, availableParallelism()),
    // For both kinds: they run side by side, together with the programs that some tests start. On a busy machine with
    // four cores, a test that takes a quarter of a second on its own can take five.
    testTimeout: 30_000,
    projects: [
      { extends: true, test: { name: 'unit', include: ['tests/unit/**/*.test.ts'] } },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          globalSetup: ['tests/support/global-setup.ts'],
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
