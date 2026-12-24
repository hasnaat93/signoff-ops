import { defineConfig } from "vitest/config";

// `npm test`: every test except tests/local (real processes, local only) and tests/build (needs `next build`; CI runs it after the build).
export default defineConfig({
  test: {
    include: ["tests/**/*.test.{ts,tsx}", "evals/deterministic/**/*.test.ts"],
    exclude: ["tests/local/**", "tests/build/**", "node_modules/**"],
    environment: "node",
    testTimeout: 20000,
  },
});
