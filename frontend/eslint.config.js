import js from '@eslint/js'
import vuePrettierConfig from '@vue/eslint-config-prettier'
import pluginVue from 'eslint-plugin-vue'
import globals from 'globals'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['dist/**', 'coverage/**', 'node_modules/**', 'src/api/types.gen.ts'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...pluginVue.configs['flat/recommended'],
  {
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
      parserOptions: {
        parser: tseslint.parser,
      },
    },
  },
  vuePrettierConfig,
  {
    rules: {
      'vue/multi-word-component-names': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      // AppTable's `ariaLabel` prop must stay camelCase in templates: vue-tsc
      // resolves static `aria-*` attributes as passthrough DOM attributes
      // rather than camelizing them to match a component prop, so hyphenating
      // it (the default here) makes the required prop invisible to the type
      // checker. Every other prop keeps the repo's normal kebab-case style.
      'vue/attribute-hyphenation': ['error', 'always', { ignore: ['ariaLabel'] }],
    },
  },
  {
    files: ['src/components/ScoreSurface.vue'],
    rules: {
      // coverage_pct/recall_estimate/strategy_id are declared snake_case on
      // purpose (docs/CONVENTIONS.md — "wire and stored JSON is snake_case")
      // — a Report from the API (backend/internal/scoring/types.go) spreads
      // straight into these props with no per-field renaming at the call
      // site, which is exactly what makes it hard to hand a partial/renamed
      // object to this component by mistake.
      'vue/prop-name-casing': 'off',
    },
  },
)
