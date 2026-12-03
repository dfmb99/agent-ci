import { defineConfig, configDefaults } from "vitest/config";
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "dist/**"],
    testTimeout: 45_000,
    hookTimeout: 60_000,
  },
});
