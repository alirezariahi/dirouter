// Shared ESLint configuration for all apps and packages (flat config).
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const ignores = {
  ignores: ['**/dist/**', '**/coverage/**', '**/.turbo/**', '**/node_modules/**'],
};

/** Base TypeScript rules with type-aware linting. */
const typescript = tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      // NestJS modules are decorated empty classes.
      '@typescript-eslint/no-extraneous-class': ['error', { allowWithDecorator: true }],
      eqeqeq: ['error', 'always'],
      'no-console': 'error',
    },
  },
  {
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    files: ['**/*.test.ts', '**/*.test.tsx'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      // Async mocks without await are normal in tests.
      '@typescript-eslint/require-await': 'off',
    },
  },
);

/** Configuration for Node apps and packages. */
export const node = [
  ignores,
  ...typescript,
  { languageOptions: { globals: globals.node } },
  prettier,
];

/** Configuration for React apps and packages. */
export const react = [
  ignores,
  ...typescript,
  {
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks, 'react-refresh': reactRefresh },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      // Browser bundles take only the browser-safe parts of the workspace: the root of
      // @dirouter/shared pulls Node modules (net, dns, http), the database package never belongs
      // in a browser. Its subpaths money, national-id and permissions are pure.
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@dirouter/shared',
              message:
                'Node-only in the browser; import a browser-safe subpath such as @dirouter/shared/money.',
            },
            { name: '@dirouter/shared/mail', message: 'Node-only (SMTP); not for the browser.' },
            {
              name: '@dirouter/routing',
              message:
                'Node-only in the browser; the static target order is @dirouter/routing/order.',
            },
          ],
          patterns: [
            { group: ['node:*'], message: 'Node built-ins are not available in the browser.' },
            {
              group: ['@dirouter/db', '@dirouter/db/*'],
              message: 'The database package is server-only.',
            },
          ],
        },
      ],
    },
  },
  prettier,
];

export default node;
