import { defineConfig } from "vitest/config";

// Default environment is Node. DOM/component tests opt in per file with the
// `@vitest-environment happy-dom` pragma.
export default defineConfig({
  // Mirror the app's `@` alias (vite.config.ts) so tests can import modules that use it.
  resolve: { alias: { "@": new URL("./src", import.meta.url).pathname } },
  test: {
    include: ["src/**/*.test.ts"],
    setupFiles: ["./src/test/setup.ts"],
  },
});
