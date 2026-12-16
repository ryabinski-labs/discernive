// Where the browser should be pointed so WebAuthn is available at all.
//
// Chrome exposes window.PublicKeyCredential only in a secure context: https,
// or a loopback host. CI addresses the frontend by its compose service name —
// http://frontend:21588, because a published port does not land on a
// containerised job's loopback (scripts/ci/start-stack-for-qa-e2e.sh's header
// has the full reasoning) — and at that origin the product is *right* to
// answer "This browser cannot create passkeys". The two passkey scenarios
// could never have passed there.
//
// They also never ran until they failed. Every earlier CI run on the branch
// that added them failed a step ahead of qa-e2e, and a failed step skips the
// ones after it, so a scenario that could not pass in CI looked green for as
// long as something else was red. That is the reason this lives in its own
// module with its own tests rather than inline in qa-e2e.mjs: the failure mode
// is a check that silently never happens.
//
// The fix is to hand the browser a loopback origin that reaches the same
// server. Chrome's --host-resolver-rules rewrites resolution and nothing else,
// so the origin — and with it the RP ID and the RP origin — stays
// http://localhost:21588. That is the pair docker-compose.yml already gives
// the backend (WEBAUTHN_RP_ID=localhost, WEBAUTHN_RP_ORIGINS=http://localhost:
// 21588), so CI exercises the same WebAuthn configuration a developer does
// rather than a second one invented for it.
import dns from 'node:dns/promises'

/**
 * Whether a browser at this origin gets the secure-context web platform —
 * WebAuthn, and everything else gated the same way.
 *
 * Loopback is trusted by hostname, not by resolution: Chrome decides this from
 * the URL, so a name that merely resolves to 127.0.0.1 is still not secure.
 */
export function isSecureContextOrigin(frontendUrl) {
  const url = new URL(frontendUrl)
  return (
    url.protocol === 'https:' ||
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1' ||
    url.hostname === '[::1]'
  )
}

/**
 * The origin to drive, and the Chromium arguments that make it reach the stack.
 *
 * Returns the URL unchanged, no arguments, and an identity `reachable` when it
 * is already secure — the developer case, where this is a no-op. `reachable`
 * maps a URL at the driven origin back to one this process can route to, which
 * is only the same URL when nothing was remapped.
 *
 * `lookup` is injected so this is testable without a resolvable host: the
 * whole point of the module is a code path that only ever runs somewhere its
 * test cannot go.
 */
export async function loopbackOrigin(frontendUrl, lookup = dns.lookup) {
  if (isSecureContextOrigin(frontendUrl)) {
    return { url: frontendUrl, args: [], reachable: (url) => url }
  }

  const url = new URL(frontendUrl)

  // Mapped to an address rather than to the name: the rule is applied by the
  // browser's own resolver, and pinning the answer here means a scenario
  // failure can never be the browser having resolved the name differently than
  // this process did.
  let address
  try {
    ;({ address } = await lookup(url.hostname))
  } catch (error) {
    throw new Error(
      `${frontendUrl} is not a secure context, so a browser there exposes no WebAuthn, and ` +
        `"${url.hostname}" could not be resolved to map a loopback origin onto it: ${error.message}`,
    )
  }

  // The port carries across unchanged. An RP origin includes it, so a loopback
  // origin on a different port would be a different relying party.
  const mapped = new URL(frontendUrl)
  mapped.hostname = 'localhost'

  // The mapping is the browser's, not this process's. Node still has to reach
  // the stack by the name it was given: inside a containerised job "localhost"
  // is the job's own container and nothing is listening there. So anything
  // fetched from here rather than from the page — S13 walks the app's links and
  // checks each one over HTTP — has to be translated back first.
  const browserOrigin = mapped.origin
  const processOrigin = new URL(frontendUrl).origin
  return {
    url: browserOrigin,
    args: [`--host-resolver-rules=MAP localhost ${address}`],
    reachable: (url) =>
      url.startsWith(browserOrigin) ? processOrigin + url.slice(browserOrigin.length) : url,
  }
}
