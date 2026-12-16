/**
 * Client-side mirror of backend/internal/safety/hostname.go +
 * backend/internal/safety/rulesdata/default_rules.yaml (PRD §10.4, UX-6).
 *
 * Why this exists as a duplicate rather than a network call: there is no
 * dry-run/"check this hostname" endpoint, and NewProjectPage.vue needs to
 * refuse a production-looking base URL the instant it's typed (AC2), not
 * after a round trip to POST/PATCH /projects. Divergence from the backend
 * rules can only ever make this check stricter or looser than the
 * authoritative one — never a security hole — because
 * backend/internal/projects/service.go re-runs safety.Checker.CheckHostname
 * against the same field before anything is persisted, every time, whether
 * or not this file agrees with it.
 *
 * Keep HOSTNAME_RULES in sync with default_rules.yaml by hand when that file
 * changes. See hostnameSafety.spec.ts for a parity table mirrored from
 * backend/internal/safety/hostname_test.go.
 */

export interface HostnameRules {
  devHosts: readonly string[]
  devHostSuffixes: readonly string[]
  devCidrs: readonly string[]
  productionSubdomainPrefixes: readonly string[]
  productionLabelSubstrings: readonly string[]
  multiPartPublicSuffixes: readonly string[]
  knownSaaSProductionDomains: readonly string[]
  /**
   * Whether the bare apex of a registered domain is refused purely for
   * having no subdomain. Ships false — see the `refuse_apex_domains`
   * comment in default_rules.yaml for why this one rule is different from
   * the lists around it.
   */
  refuseApexDomains: boolean
}

// Mirrors backend/internal/safety/rulesdata/default_rules.yaml exactly.
export const HOSTNAME_RULES: HostnameRules = {
  refuseApexDomains: false,
  devHosts: ['localhost', 'target-web', 'target-api', 'target-cli'],
  devHostSuffixes: ['.local'],
  devCidrs: ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
  productionSubdomainPrefixes: ['www', 'api'],
  productionLabelSubstrings: ['prod', 'production', 'live'],
  multiPartPublicSuffixes: [
    'co.uk',
    'org.uk',
    'gov.uk',
    'ac.uk',
    'me.uk',
    'com.au',
    'net.au',
    'org.au',
    'co.nz',
    'co.jp',
    'or.jp',
    'ne.jp',
    'com.br',
    'co.za',
    'co.in',
    'com.cn',
    'net.cn',
    'org.cn',
    'com.mx',
    'co.kr',
    'com.sg',
  ],
  knownSaaSProductionDomains: [
    'acme.com',
    'example.com',
    'example.net',
    'example.org',
    'salesforce.com',
    'force.com',
    'workday.com',
    'workday.net',
    'atlassian.net',
    'atlassian.com',
    'zendesk.com',
    'hubspot.com',
    'hubspot.io',
    'shopify.com',
    'myshopify.com',
    'stripe.com',
    'github.com',
    'gitlab.com',
    'bitbucket.org',
    'google.com',
    'googleapis.com',
    'gmail.com',
    'amazonaws.com',
    'azurewebsites.net',
    'cloudfront.net',
    'herokuapp.com',
    'vercel.app',
    'netlify.app',
    'netlify.com',
    'okta.com',
    'auth0.com',
    'slack.com',
    'zoom.us',
    'digitalocean.com',
    'cloudflare.com',
    'office365.com',
    'microsoft.com',
    'live.com',
    'outlook.com',
  ],
}

// Sample targets suggested in every refusal (AC2) — the platform's own
// docker-compose.samples.yml services, matching sampleTargetHint in
// backend/internal/safety/hostname.go.
export const SAMPLE_TARGET_URLS = [
  'http://target-web:7101',
  'http://target-api:7102',
  'http://target-cli:7103',
] as const

export const HOSTNAME_RULE_KNOWN_SAAS_DOMAIN = 'known_saas_production_domain' as const
export const HOSTNAME_RULE_APEX_DOMAIN = 'apex_domain' as const
export const HOSTNAME_RULE_PRODUCTION_SUBDOMAIN_PREFIX = 'production_subdomain_prefix' as const
export const HOSTNAME_RULE_PRODUCTION_LABEL = 'production_label' as const

export type HostnameRule =
  | typeof HOSTNAME_RULE_KNOWN_SAAS_DOMAIN
  | typeof HOSTNAME_RULE_APEX_DOMAIN
  | typeof HOSTNAME_RULE_PRODUCTION_SUBDOMAIN_PREFIX
  | typeof HOSTNAME_RULE_PRODUCTION_LABEL

const RULE_DESCRIPTION: Record<HostnameRule, string> = {
  [HOSTNAME_RULE_KNOWN_SAAS_DOMAIN]: 'a known production SaaS/company domain',
  [HOSTNAME_RULE_APEX_DOMAIN]: 'the bare apex of a registered domain, with no subdomain at all',
  [HOSTNAME_RULE_PRODUCTION_SUBDOMAIN_PREFIX]: 'a conventional production entry point ("www" or "api")',
  [HOSTNAME_RULE_PRODUCTION_LABEL]: 'a label that reads as production ("prod", "production" or "live")',
}

export interface HostnameRefusal {
  /** The lowercased, trailing-dot-stripped host that was evaluated. */
  host: string
  rule: HostnameRule
  /** The fragment of `host` that triggered `rule`. */
  match: string
  /** Full sentence for the inline refusal: names the rule and suggests a
   *  sample target, per AC2. */
  message: string
}

/**
 * Extracts and lowercases the host from raw, which may be a bare host, a
 * "host:port" pair, or a full URL — mirrors
 * backend/internal/safety/hostname.go's hostnameOf. Returns null for empty
 * or unparseable input (a malformed-URL problem, not a production-hostname
 * one — left to the field's own required/format validation).
 */
export function extractHostname(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  // Default to "//" so a schemeless "host:port" is parsed as authority, not
  // as scheme "host" + opaque "port" — same trick as the Go implementation.
  const candidate = trimmed.includes('//') ? trimmed : `//${trimmed}`

  let url: URL
  try {
    url = new URL(candidate, 'http://placeholder.invalid')
  } catch {
    return null
  }

  const host = url.hostname.replace(/\.+$/, '').toLowerCase()
  return host || null
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n > 255) return null
    value = (value << 8) | n
  }
  return value >>> 0
}

function isIpv4(host: string): boolean {
  return /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

function ipInCidr(ip: string, cidr: string): boolean {
  const [range, bitsStr] = cidr.split('/')
  const bits = Number(bitsStr)
  const ipInt = ipv4ToInt(ip)
  const rangeInt = range ? ipv4ToInt(range) : null
  if (ipInt === null || rangeInt === null || Number.isNaN(bits)) return false
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return (ipInt & mask) === (rangeInt & mask)
}

function isDevAllowed(host: string, rules: HostnameRules): boolean {
  if (rules.devHosts.some((h) => h.toLowerCase() === host)) return true
  if (rules.devHostSuffixes.some((suffix) => host.endsWith(suffix.toLowerCase()))) return true
  if (isIpv4(host)) {
    return rules.devCidrs.some((cidr) => ipInCidr(host, cidr))
  }
  return false
}

/**
 * Computes host's registrable ("apex") domain: normally its last two
 * labels, or its last three when the last two match a
 * multiPartPublicSuffixes entry (e.g. "co.uk"). Returns null for IP
 * addresses and single-label hosts, which have no registrable domain.
 */
function registrableDomain(host: string, rules: HostnameRules): string | null {
  if (isIpv4(host)) return null
  const labels = host.split('.')
  if (labels.length < 2) return null

  let n = 2
  if (labels.length >= 3) {
    const lastTwo = labels.slice(-2).join('.')
    if (rules.multiPartPublicSuffixes.some((suffix) => suffix.toLowerCase() === lastTwo)) {
      n = 3
    }
  }
  return labels.slice(-n).join('.')
}

function matchProductionRule(
  host: string,
  rules: HostnameRules,
): { rule: HostnameRule; match: string } | null {
  const domain = registrableDomain(host, rules)

  if (domain && rules.knownSaaSProductionDomains.some((d) => d.toLowerCase() === domain)) {
    return { rule: HOSTNAME_RULE_KNOWN_SAAS_DOMAIN, match: domain }
  }

  if (rules.refuseApexDomains && domain && domain === host) {
    return { rule: HOSTNAME_RULE_APEX_DOMAIN, match: domain }
  }

  const labels = host.split('.')
  if (labels.length >= 2) {
    const leftmost = labels[0]!
    const prefixMatch = rules.productionSubdomainPrefixes.find((p) => p.toLowerCase() === leftmost)
    if (prefixMatch) {
      return { rule: HOSTNAME_RULE_PRODUCTION_SUBDOMAIN_PREFIX, match: leftmost }
    }
  }

  for (const label of labels) {
    const substrMatch = rules.productionLabelSubstrings.find(
      (substr) => substr !== '' && label.includes(substr.toLowerCase()),
    )
    if (substrMatch) {
      return { rule: HOSTNAME_RULE_PRODUCTION_LABEL, match: label }
    }
  }

  return null
}

function buildMessage(host: string, rule: HostnameRule, match: string): string {
  return (
    `Refusing "${host}" — this looks like a production target ` +
    `(matched rule "${rule}": ${RULE_DESCRIPTION[rule]}, on "${match}"). ` +
    `Point this project at a sample target instead — ${SAMPLE_TARGET_URLS[0]} is one — ` +
    `or use a genuinely non-production host.`
  )
}

/**
 * Refuses raw (a bare host, a "host:port" pair, or a full URL) when it
 * looks like a production target and is not on the dev allowlist. Returns
 * null when raw is acceptable, empty, or not yet parseable as a host (a
 * field required/format error is a different, separate concern).
 */
export function checkHostnameSafety(
  raw: string,
  rules: HostnameRules = HOSTNAME_RULES,
): HostnameRefusal | null {
  const host = extractHostname(raw)
  if (!host) return null
  if (isDevAllowed(host, rules)) return null

  const matched = matchProductionRule(host, rules)
  if (!matched) return null

  return {
    host,
    rule: matched.rule,
    match: matched.match,
    message: buildMessage(host, matched.rule, matched.match),
  }
}
