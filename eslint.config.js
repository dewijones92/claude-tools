// Type-aware linting, with no warning tier: every rule is an error and
// `npm run lint` runs with --max-warnings 0. A warning nobody has to fix is a
// warning that accumulates, and these tools run unattended - the cost of a
// defect reaching a 5-minute timer is far higher than the cost of fixing a lint
// error now.
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules/**", "eslint.config.js"] },
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // stdout is a data channel here (claude-usage.ts emits JSON on it), so
      // logging goes through src/log.ts, which writes to stderr and the JSONL
      "no-console": "error",
      // numbers interpolate unambiguously; the rule's value is catching objects
      // ("[object Object]") and nullables ("null") reaching a user-facing string
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      // `(chunk) => (buffer += chunk)` is idiomatic for a stream handler
      "@typescript-eslint/no-confusing-void-expression": ["error", { ignoreArrowShorthand: true }],
      // these tools spawn processes and delete things; an ignored promise is a
      // kill or a write that silently did not happen
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "require-await": "off",
      "@typescript-eslint/require-await": "error",
      // a swallowed error is the failure mode this codebase exists to avoid
      "@typescript-eslint/only-throw-error": "error",
      "@typescript-eslint/prefer-promise-reject-errors": "error",
      "no-return-await": "off",
      "@typescript-eslint/return-await": ["error", "always"],
      "eqeqeq": ["error", "always"],
      "no-var": "error",
      "prefer-const": "error",
      "no-param-reassign": "error",
      "no-implicit-coercion": "error",
    },
  },
  {
    // The CLI entry points ARE user-facing programs: their console output is
    // the product, not stray debug. Inside src/ it stays banned, so library
    // code cannot print behind a caller's back or corrupt a JSON stdout.
    // src/cli.ts is the usage/exit helper, so it prints by definition.
    files: [
      "claude-usage.ts",
      "claude-usage-monitor.ts",
      "claude-transcript.ts",
      "wsl-memory-watchdog.ts",
      "src/cli.ts",
    ],
    rules: { "no-console": "off" },
  },
  {
    // the E2E and the tests drive real processes and print a human report;
    // console is their output medium, not a stray debug line
    files: ["*.test.ts", "e2e-restore-loop.ts"],
    rules: {
      "no-console": "off",
      "@typescript-eslint/no-unnecessary-condition": "off",
      // node:test's test() returns a promise the runner owns; awaiting each
      // call would serialise the suite. Production code keeps the rule.
      "@typescript-eslint/no-floating-promises": "off",
    },
  },
);
