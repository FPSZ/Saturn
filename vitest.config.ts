import { convertPathToPattern } from 'tinyglobby';
import { defineConfig } from 'vitest/config';
import { workspacePackageDirectories } from './scripts/workspace-packages.mjs';

const ci = process.env.CI === 'true';
const packages = workspacePackageDirectories(import.meta.dirname);

export default defineConfig({
  test: {
    include: [
      'tests/**/*.test.ts',
      ...packages.map((directory) => `${convertPathToPattern(directory)}/**/*.test.ts`),
    ],
    setupFiles: ['tests/fixtures/test-setup.ts'],
    // SQLite/Host fixtures share disk and spawn their own processes on small hosted runners.
    maxWorkers: ci ? (process.platform === 'win32' ? 1 : 2) : 4,
    testTimeout: ci ? 30_000 : 5_000,
    hookTimeout: ci ? 30_000 : 10_000,
    expect: { poll: { timeout: ci ? 5_000 : 1_000 } },
  },
});
