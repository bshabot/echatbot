import js from '@eslint/js'
import globals from 'globals'
import react from 'eslint-plugin-react'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'

export default [
  { ignores: ['dist', 'supabase/functions/**/*.ts', '.claude/worktrees', '**/node_modules', '_val.mjs', '_*.mjs', 'public/**/*.min.js'] },
  {
    files: ['**/*.{js,jsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
      parserOptions: {
        ecmaVersion: 'latest',
        ecmaFeatures: { jsx: true },
        sourceType: 'module',
      },
    },
    settings: { react: { version: '19.0' } },
    plugins: {
      react,
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...js.configs.recommended.rules,
      ...react.configs.recommended.rules,
      ...react.configs['jsx-runtime'].rules,
      ...reactHooks.configs.recommended.rules,
      'react/jsx-no-target-blank': 'off',
      'react-refresh/only-export-components': [
        'warn',
        { allowConstantExport: true },
      ],
    },
  },
  {
    // Node-side code: scripts, Netlify/Supabase functions, tests, tooling and config files.
    files: [
      'scripts/**/*.{js,mjs,cjs}',
      'netlify/**/*.{js,mjs,cjs}',
      'test/**/*.{js,mjs,cjs}',
      'tools/**/*.{js,mjs,cjs}',
      'supabase/functions/**/*.{js,mjs,cjs}',
      'vite.config.js',
      '*.config.js',
    ],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser, Deno: 'readonly' },
    },
  },
]
