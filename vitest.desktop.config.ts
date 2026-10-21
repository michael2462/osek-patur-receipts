import { defineConfig } from "vitest/config";

/** Desktop-app tests (npm run test:desktop): Electron's PDF output and the packaged app itself. Slow; not part of `npm test`. */
export default defineConfig({
  test: {
    include: ["tests/desktop/**/*.test.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
