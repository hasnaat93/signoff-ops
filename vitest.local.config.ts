import { defineConfig } from "vitest/config";

// `npm run test:local`: real child processes (AC-09). Not run in CI.
export default defineConfig({
  test: { include: ["tests/local/**/*.test.ts"], environment: "node", testTimeout: 60000 },
});
