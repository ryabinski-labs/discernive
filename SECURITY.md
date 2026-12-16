# Security Policy

## Supported Versions

Discernive is an experimental open-source prototype. Only the latest commit on
the default branch (`main`) receives fixes; there are no supported release
branches or LTS versions.

## Reporting a Vulnerability

**Do not open a public GitHub issue for a security vulnerability.**

Report vulnerabilities privately through GitHub's private vulnerability
reporting for this repository:

<https://github.com/ryabinski-labs/discernive/security/advisories/new>

Include a short description, affected commit or file path, reproduction steps
or proof of concept, impact, and any suggested remediation. Use synthetic
fixtures and redact all credentials, tokens, and personal data from reports.

## Disclosure

Reports are handled on a best-effort, coordinated basis by the maintainers
listed in [`MAINTAINERS.md`](MAINTAINERS.md). There is no bug bounty and no
guaranteed response-time SLA. Maintainers will acknowledge a report, assess
impact, and coordinate a fix and advisory when warranted. Please allow time for
a fix before public disclosure.

## Out of Scope

- Findings that require access to credentials or infrastructure that is no
  longer operated (the hosted production deployment has been decommissioned).
- Reports about third-party services or dependencies that do not affect how this
  repository uses them; report those upstream.
- Denial-of-service or brute-force testing against any live third-party system.
- The experimental M1 scoring methodology's accuracy, which is explicitly
  documented as not production-ready.

## Secret Handling

Never commit real credentials. Local defaults in `.env.example` are for local
development only. See [`docs/CONVENTIONS.md`](docs/CONVENTIONS.md) for the
repository's redaction invariants.
