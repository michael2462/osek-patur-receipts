import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // The desktop app's tests start Electron: `npm run test:desktop`.
    exclude: ["tests/desktop/**", "node_modules/**"],
    environment: "node",
  },
});
