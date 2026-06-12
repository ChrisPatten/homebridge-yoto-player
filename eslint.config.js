// @ts-check
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist', 'coverage', 'node_modules', 'eslint.config.js'] },

  // Plugin source: full type-aware linting.
  {
    files: ['src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Structurally enforces CLAUDE.md invariant #4 (never crash Homebridge):
      // an unawaited promise that rejects becomes an unhandled rejection.
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },

  // Dev scripts and tests: lighter rules, no type-aware project required.
  {
    files: ['scripts/**/*.ts', 'test/**/*.ts', '**/*.config.ts'],
    extends: [...tseslint.configs.recommended],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
);
