import { defineConfig } from 'vitest/config';

/** The probe suite: real browsers, real servers. See `src/env/handoff-live.probe.test.ts`. */
export default defineConfig({
  test: { include: ['src/**/*.probe.test.ts'], testTimeout: 120_000, hookTimeout: 60_000 },
});
