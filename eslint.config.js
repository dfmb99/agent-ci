import tseslint from "typescript-eslint";

export default [
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      ".local/**",
      "benchmark-results/**",
      "**/.wrangler/**",
    ],
  },
  ...tseslint.configs.recommended,
];
