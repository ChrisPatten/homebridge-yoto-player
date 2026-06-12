import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // CLAUDE.md: all tests must pass with no network and no player.
  },
});
