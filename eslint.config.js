// ESLint "flat config" (the modern format, ESLint v9+).
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/', 'coverage/'] },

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

  // The console logger implementation is the one place allowed to touch console.
  {
    files: ['src/lib/logger/console-logger.ts'],
    rules: { 'no-console': 'off' },
  },

  // Must be last: turns off ESLint rules that would fight with Prettier.
  prettier,
);
