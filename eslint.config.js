// ESLint "flat config" (the modern format, ESLint v9+).
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/', 'coverage/', 'reports/', '_shelved/'] },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    languageOptions: {
      globals: globals.node,
    },
    rules: {
      // Allow intentionally-unused args/vars when prefixed with _ (e.g. Express `_next`).
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      // Enforce `import type` for type-only imports (pairs with verbatimModuleSyntax).
      '@typescript-eslint/consistent-type-imports': 'error',
      // Use the logger, not console. Keeps all output structured and level-controlled.
      'no-console': 'error',
    },
  },

  // The console logger is the one place allowed to touch console (and the test setup, which
  // silences it).
  {
    files: ['src/lib/logger/console-logger.ts', 'tests/setup-env.ts'],
    rules: { 'no-console': 'off' },
  },
  {
    // The load test (#63) prints its report for a person, not log lines.
    files: ['scripts/load/**/*.ts'],
    rules: { 'no-console': 'off' },
  },

  // The admin dashboard runs in the browser.
  {
    files: ['public/**/*.js'],
    languageOptions: { globals: globals.browser },
  },

  // Must be last: turns off ESLint rules that would fight with Prettier.
  prettier,
);
