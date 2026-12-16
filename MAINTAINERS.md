# Maintainers

This file is the human-readable source of truth for project maintainers. Mirror
these entries to GitHub repository permissions through a dedicated maintainer
team or explicit collaborator access.

Maintainers can merge pull requests to the default branch after required
CI/status checks pass. A blanket approving review is not required by default,
and non-maintainers must not be able to merge even if checks pass.

## Maintainer roster

| Maintainer | GitHub | Email | Scope |
| --- | --- | --- | --- |
| Yoni Ryabinski | [@cigan1](https://github.com/cigan1) | cigan1@gmail.com | Maintainer: all areas, release authority, security intake |

## Ownership and escalation

- **Default branch and releases:** the maintainer listed above.
- **Security reports:** use GitHub private vulnerability reporting (see
  [`SECURITY.md`](SECURITY.md)); the maintainer triages the report privately.
- **Code ownership documentation:** see [`.github/CODEOWNERS`](.github/CODEOWNERS).
- **Conduct reports:** use the private reporting channel described in
  [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).

This project currently has a single human maintainer. It uses the
maintainer-only, CI-gated merge model: required status checks block merges, and
only maintainers have write access to the default branch. A second approving
review is not required by default; the OpenSSF Scorecard max-score review
profile is not enabled.

Copyright (c) 2026 ryabinski-labs.
