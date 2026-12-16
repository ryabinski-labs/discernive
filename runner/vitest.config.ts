import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // The probe suite is opt-in: those files start a real Chromium against a
    // real local server, and CI's self-hosted hosts are not guaranteed to have
    // a browser installed — the same class of host-toolchain gap that blocks
    // every mobile capability today. A probe left in the default suite would
    // fail CI for a missing browser and read as a broken change. Run them with
    // `npx vitest run --config vitest.probe.config.ts`.
    exclude: [...configDefaults.exclude, 'src/**/*.probe.test.ts'],
    restoreMocks: true,
    // Applied to every test file — see network-guard.setup.ts's doc comment.
    // Blocks any outbound fetch() to a non-loopback host (in particular a
    // live call to the model API) so a missing SDK mock fails the test
    // instead of spending API credit.
    setupFiles: ['./src/test/network-guard.setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'json-summary'],
      all: true,
      include: ['src/**/*.ts'],
      // CI's project-wide floor is 75% *line* coverage (see
      // .github/workflows/ci.yml) — vitest fails the run itself when the
      // threshold isn't met, so this needs no separate CI-side parsing.
      thresholds: {
        lines: 75,
      },
    },
  },
});
