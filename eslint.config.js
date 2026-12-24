import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  {
    ignores: [
      'dist',
      'dist-canvas',
      'dist-local',
      'dist-ssr',
      'daemon/tray/node-runtime',
      'extension/dist',
      '.statecraft-live-build', // kind:live build output
      'backend/_generated', // Backend codegen
      'daemon/target', // Rust/Tauri build artifacts (minified codegen .js)
      'daemon/tray/dist', // Tauri frontend build output
      'daemon/core/src/**/*_embedded/*.mjs', // bundled validators (validator.mjs, state_validator.mjs)
      'remotion/out', // rendered marketing films
      // `tsc -b` emits .js beside every .ts in these packages (neither sets an
      // outDir). Those copies are compiled output, and linting them is
      // actively misleading: eslint reads them WITHOUT the TS plugin, so every
      // `eslint-disable @typescript-eslint/...` in them reports as
      // "Definition for rule was not found" — 50 errors with no connection to
      // any source change. Ignore the artifacts, not the sources.
      'backend/**/*.js',
      '!backend/_generated/*.js',
      'services/journey-worker/src/**/*.js',
    ],
  },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': [
        'warn',
        { allowConstantExport: true },
      ],
      // `any` is pragmatic in the Babel/Vue AST utilities (astUtils.ts,
      // vueAstUtils.ts) where node typing is painful — keep it visible as a
      // nudge rather than a hard error.
      '@typescript-eslint/no-explicit-any': 'warn',
      // Honor the `_`-prefix convention for intentionally-unused
      // bindings/params/caught errors (e.g. `_stateId`, `_nodeId`, `_caller`).
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
    },
  },
  // Block raw browser alert() in the editor — every user-facing error
  // surface now flows through useErrorState + <ErrorBanner>.
  {
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.name='alert']",
          message:
            'Use useErrorState + <ErrorBanner> instead of alert(). See src/hooks/useErrorState.ts.',
        },
      ],
    },
  },
  // Block `throw new Error(...)` inside backend/ — backend errors must
  // carry a structured code so the frontend translator can route them.
  // Use throwAppError() / appError() from backend/lib/appErrors.ts. The
  // selector is `ThrowStatement > NewExpression` so internal helpers
  // that build (but don't directly throw) plain Errors — like the
  // prReviewRuns `err()` helper that backs the CLI's [code] wire
  // contract — are not flagged.
  {
    files: ['backend/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "ThrowStatement > NewExpression[callee.name='Error']",
          message:
            'Use throwAppError() from backend/lib/appErrors instead of `throw new Error()`.',
        },
      ],
    },
  },
)
