import { h } from 'vue'
import type { RouteRecordRaw } from 'vue-router'

// Proof-of-mechanism fixture, not a real screen. It exists solely so
// src/router/__tests__/route-registration.spec.ts can assert that dropping a
// file into src/router/routes/ registers a route with zero edits to
// src/router/index.ts or any other route file — the exact guarantee parallel
// screen tasks depend on. Stripped from production builds (import.meta.env.PROD),
// so it never ships. Do not add real pages here — add a new routes/*.ts file
// instead, following the pattern in home.ts / login.ts / dashboard.ts.
const routes: RouteRecordRaw[] = import.meta.env.PROD
  ? []
  : [
      {
        path: '/__fixtures/router-registration',
        name: '__fixture-router-registration',
        component: {
          name: 'RouteRegistrationFixture',
          render: () => h('div', { 'data-testid': 'route-registration-fixture' }, 'fixture route'),
        },
        meta: { public: false, hidden: true, title: 'Route registration fixture' },
      },
    ]

export default routes
