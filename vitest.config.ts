import fs from "node:fs";
import { defineConfig } from "vitest/config";

// Keep Vite's fs allowlist and resolved imports on the same drive across Windows junctions.
if (process.platform === "win32") process.chdir(fs.realpathSync("."));

export default defineConfig({
  test: {
    maxWorkers: 4,
    include: ["tests/**/*.test.ts"],
    environment: "node",
    setupFiles: ["./tests/setup.ts"],
  },
});
