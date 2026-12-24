import { defineConfig } from "vitest/config";

// `npx vitest run --config vitest.build.config.ts`: tests that read `.next` output. CI runs it after `next build`.
export default defineConfig({
  test: { include: ["tests/build/**/*.test.ts"], environment: "node", testTimeout: 30000 },
});
