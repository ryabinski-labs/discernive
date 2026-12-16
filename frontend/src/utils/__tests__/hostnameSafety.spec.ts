import { describe, expect, it } from 'vitest'

import {
  checkHostnameSafety,
  extractHostname,
  HOSTNAME_RULE_APEX_DOMAIN,
  HOSTNAME_RULE_KNOWN_SAAS_DOMAIN,
  HOSTNAME_RULE_PRODUCTION_LABEL,
  HOSTNAME_RULE_PRODUCTION_SUBDOMAIN_PREFIX,
  HOSTNAME_RULES,
  type HostnameRule,
} from '../hostnameSafety'

// Mirrors backend/internal/safety/hostname_test.go's TestCheckHostname table
// so the two rule engines are provably in agreement — see hostnameSafety.ts's
// doc comment for why this is a duplicate rather than a network call.
describe('checkHostnameSafety', () => {
  const cases: Array<{ name: string; target: string; wantReject: boolean; wantRule?: HostnameRule }> = [
    // --- AC1's mandatory examples (backend AC2 numbering) ---
    {
      name: 'app.acme.com is rejected',
      target: 'https://app.acme.com',
      wantReject: true,
      wantRule: HOSTNAME_RULE_KNOWN_SAAS_DOMAIN,
    },
    { name: 'api.example.com is rejected', target: 'https://api.example.com', wantReject: true },
    { name: 'target-web:7101 is accepted', target: 'http://target-web:7101', wantReject: false },
    { name: 'localhost:7101 is accepted', target: 'http://localhost:7101', wantReject: false },

    // --- trailing-dot FQDN forms ---
    {
      name: 'app.acme.com. (trailing dot) is rejected',
      target: 'https://app.acme.com.',
      wantReject: true,
      wantRule: HOSTNAME_RULE_KNOWN_SAAS_DOMAIN,
    },
    {
      name: 'api.example.com. (trailing dot) is rejected',
      target: 'https://api.example.com.',
      wantReject: true,
    },
    {
      name: 'acme.com. bare apex with trailing dot is rejected',
      target: 'https://acme.com.',
      wantReject: true,
      wantRule: HOSTNAME_RULE_KNOWN_SAAS_DOMAIN,
    },
    {
      name: 'app.acme.com. with explicit port is rejected',
      target: 'app.acme.com.:443',
      wantReject: true,
      wantRule: HOSTNAME_RULE_KNOWN_SAAS_DOMAIN,
    },
    {
      name: 'trailing dot accepted for dev allowlist too',
      target: 'http://target-web.:7101',
      wantReject: false,
    },

    // --- known SaaS production domains ---
    {
      name: 'bare acme.com apex',
      target: 'https://acme.com',
      wantReject: true,
      wantRule: HOSTNAME_RULE_KNOWN_SAAS_DOMAIN,
    },
    {
      name: 'checkout.stripe.com',
      target: 'https://checkout.stripe.com',
      wantReject: true,
      wantRule: HOSTNAME_RULE_KNOWN_SAAS_DOMAIN,
    },
    {
      name: 'heroku app subdomain',
      target: 'https://my-app.herokuapp.com',
      wantReject: true,
      wantRule: HOSTNAME_RULE_KNOWN_SAAS_DOMAIN,
    },
    {
      name: 'vercel app subdomain',
      target: 'https://my-app.vercel.app',
      wantReject: true,
      wantRule: HOSTNAME_RULE_KNOWN_SAAS_DOMAIN,
    },
    {
      name: 'api gateway on amazonaws.com, three subdomains deep',
      target: 'https://svc.execute-api.us-east-1.amazonaws.com',
      wantReject: true,
      wantRule: HOSTNAME_RULE_KNOWN_SAAS_DOMAIN,
    },
    {
      name: 'workday portal',
      target: 'https://portal.workday.com',
      wantReject: true,
      wantRule: HOSTNAME_RULE_KNOWN_SAAS_DOMAIN,
    },
    {
      name: 'known domain match is case-insensitive',
      target: 'HTTPS://APP.ACME.COM',
      wantReject: true,
      wantRule: HOSTNAME_RULE_KNOWN_SAAS_DOMAIN,
    },

    // --- apex domains of (non-blocklisted) registered domains: accepted
    // under the shipped rules, mirroring refuse_apex_domains: false. See
    // the opt-in test below for the rule itself. ---
    { name: 'bare two-label apex', target: 'https://mystartup.io', wantReject: false },
    {
      name: 'bare apex, multi-part public suffix co.uk',
      target: 'https://mycompany.co.uk',
      wantReject: false,
    },
    { name: 'bare apex with explicit port', target: 'https://mystartup.io:443', wantReject: false },

    // --- www./api. subdomains of registered domains ---
    {
      name: 'www subdomain',
      target: 'https://www.mystartup.io',
      wantReject: true,
      wantRule: HOSTNAME_RULE_PRODUCTION_SUBDOMAIN_PREFIX,
    },
    {
      name: 'api subdomain',
      target: 'https://api.mystartup.io',
      wantReject: true,
      wantRule: HOSTNAME_RULE_PRODUCTION_SUBDOMAIN_PREFIX,
    },
    {
      name: 'www subdomain of multi-part-suffix domain',
      target: 'https://www.mycompany.co.uk',
      wantReject: true,
      wantRule: HOSTNAME_RULE_PRODUCTION_SUBDOMAIN_PREFIX,
    },

    // --- labels containing prod/production/live ---
    {
      name: 'prod label',
      target: 'https://prod.mystartup.io',
      wantReject: true,
      wantRule: HOSTNAME_RULE_PRODUCTION_LABEL,
    },
    {
      name: 'production label',
      target: 'https://production.mystartup.io',
      wantReject: true,
      wantRule: HOSTNAME_RULE_PRODUCTION_LABEL,
    },
    {
      name: 'live substring in a compound label',
      target: 'https://app-live.mystartup.io',
      wantReject: true,
      wantRule: HOSTNAME_RULE_PRODUCTION_LABEL,
    },
    {
      name: 'prod substring uppercase',
      target: 'https://PROD-EU.mystartup.io',
      wantReject: true,
      wantRule: HOSTNAME_RULE_PRODUCTION_LABEL,
    },

    // --- dev allowlist: exact hosts ---
    { name: 'target-api accepted', target: 'http://target-api:7102', wantReject: false },
    { name: 'target-cli accepted', target: 'http://target-cli:7103', wantReject: false },
    { name: 'bare localhost, no scheme or port', target: 'localhost', wantReject: false },

    // --- dev allowlist: *.local suffix ---
    { name: '*.local suffix accepted', target: 'http://myhost.local:8080', wantReject: false },

    // --- dev allowlist: loopback / RFC1918 ---
    { name: '127.0.0.1 accepted', target: 'http://127.0.0.1:8080', wantReject: false },
    { name: '10.x RFC1918 accepted', target: 'http://10.0.5.4:3000', wantReject: false },
    { name: '172.16-31.x RFC1918 accepted', target: 'http://172.20.0.5:9000', wantReject: false },
    { name: '192.168.x RFC1918 accepted', target: 'http://192.168.1.50', wantReject: false },

    // --- outside RFC1918 is not auto-allowed, but also doesn't necessarily
    // match a rejection heuristic ---
    { name: 'bare host, one label, no dots', target: 'http://sandboxhost:9000', wantReject: false },

    // --- an unlisted subdomain of an unlisted domain: heuristic silence is
    // not a false positive ---
    {
      name: 'unlisted subdomain of unlisted domain is accepted',
      target: 'https://staging.internal-tool.dev',
      wantReject: false,
    },
  ]

  it('has at least 20 cases (parity with the backend AC1 table)', () => {
    expect(cases.length).toBeGreaterThanOrEqual(20)
  })

  for (const tc of cases) {
    it(tc.name, () => {
      const result = checkHostnameSafety(tc.target)
      if (!tc.wantReject) {
        expect(result).toBeNull()
        return
      }
      expect(result).not.toBeNull()
      if (tc.wantRule) {
        expect(result?.rule).toBe(tc.wantRule)
      }
      expect(result?.message).toContain(result!.rule)
      expect(result?.message).toContain('target-web')
      expect(result?.message).toContain('sample target')
    })
  }

  it('treats an empty or unparseable target as "not a hostname problem" (returns null)', () => {
    expect(checkHostnameSafety('   ')).toBeNull()
  })

  it('extractHostname lowercases and strips a trailing dot', () => {
    expect(extractHostname('HTTPS://APP.ACME.COM.')).toBe('app.acme.com')
  })

  it('a custom rules object can extend the dev allowlist without a code change', () => {
    const extended = {
      devHosts: ['localhost', 'target-web', 'target-api', 'target-cli', 'prod.mystartup.io'],
      devHostSuffixes: ['.local'],
      devCidrs: ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
      productionSubdomainPrefixes: ['www', 'api'],
      productionLabelSubstrings: ['prod', 'production', 'live'],
      multiPartPublicSuffixes: [],
      knownSaaSProductionDomains: [],
      refuseApexDomains: false,
    }
    expect(checkHostnameSafety('https://prod.mystartup.io', extended)).toBeNull()
  })

  // Parity with TestCheckHostnameApexRuleIsOffByDefaultAndOptIn. The field
  // is the one thing that must not drift from the backend here: a form that
  // refuses a host the API would accept is the failure this whole mirror
  // exists to avoid, and it is invisible until an operator hits it.
  it('does not refuse a bare apex domain by default, and does when the rule is switched on', () => {
    expect(HOSTNAME_RULES.refuseApexDomains).toBe(false)
    expect(checkHostnameSafety('https://mystartup.io')).toBeNull()

    const strict = { ...HOSTNAME_RULES, refuseApexDomains: true }
    const refusal = checkHostnameSafety('https://mystartup.io', strict)
    expect(refusal?.rule).toBe(HOSTNAME_RULE_APEX_DOMAIN)

    // Still scoped to the apex: a subdomain says nothing about production.
    expect(checkHostnameSafety('https://staging.mystartup.io', strict)).toBeNull()
  })
})
