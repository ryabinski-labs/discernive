import { describe, expect, it } from 'vitest';

import {
  capabilityOrigins,
  capabilityRequestTargets,
  deferredCapabilityReached,
  identityOutOfReachReason,
  partitionByIdentityReach,
} from './identity-reach.js';
import type { Capability } from '../schemas/index.js';

const APP = 'https://app.example.dev';
const API = 'https://mbx.example.dev';

function capability(overrides: Partial<Capability> & Pick<Capability, 'capability_key' | 'surface'>): Capability {
  return {
    name: 'a capability',
    intended_behavior: 'it works',
    acceptance_criteria: ['it works'],
    criticality: 'high',
    entry_points: ['/'],
    provenance: 'auto',
    provenance_actor: 'system',
    provenance_at: '2026-08-25T00:00:00.000Z',
    ...overrides,
  };
}

describe('capabilityOrigins — input that does not parse', () => {
  /**
   * Comprehension writes entry points as free text, so a string that looks
   * like a URL and is not one reaches here eventually. Falling back to the
   * surface origin is the safe reading: treating it as its own unknown origin
   * would mark the capability unreachable and silently stop testing it, and
   * treating the parse failure as "no origin at all" would mark it unbounded
   * and therefore reachable — a guess dressed as a fact.
   */
  it('falls back to the surface origin when an http-looking entry point does not parse', () => {
    const cap = capability({ capability_key: 'api:mailbox:fetch-messages', surface: 'api', entry_points: ['http://'] });
    expect(capabilityOrigins(cap, APP, API)).toEqual([API]);
  });

  it('falls back past a malformed host to the surface origin', () => {
    const cap = capability({ capability_key: 'web:inbox:read-thread', surface: 'web', entry_points: ['https://exa mple.com/x'] });
    expect(capabilityOrigins(cap, APP, API)).toEqual([APP]);
  });

  /**
   * The one case where no origin resolves at all: the project's own base URLs
   * do not parse either, so there is no fallback to fall back to.
   *
   * `partitionByIdentityReach` reads the empty list as nothing off-origin and
   * therefore reachable — the capability is tested as normal. That is the
   * deliberate choice: a run whose base URLs do not parse is misconfigured far
   * upstream of this rule, and blocking its whole batch here would report a
   * platform misconfiguration as an identity boundary. Pinned so the coupling
   * is visible if either side changes.
   */
  it('returns no origins when neither the entry point nor the base URLs parse, and the capability stays reachable', () => {
    const cap = capability({ capability_key: 'api:mailbox:fetch-messages', surface: 'api', entry_points: ['/v1/fetch'] });
    expect(capabilityOrigins(cap, 'not-a-url', 'also-not-a-url')).toEqual([]);

    const partition = partitionByIdentityReach([cap], [APP], 'not-a-url', 'also-not-a-url');
    expect(partition.reachable).toEqual([cap]);
    expect(partition.unreachable).toEqual([]);
  });

  it('falls back from an unparseable api base url to the web origin', () => {
    const cap = capability({ capability_key: 'api:mailbox:fetch-messages', surface: 'api', entry_points: ['/v1/fetch'] });
    expect(capabilityOrigins(cap, APP, 'not-a-url')).toEqual([APP]);
  });
});

describe('capabilityOrigins', () => {
  it('resolves a bare path on the api surface to the api origin, not the web one', () => {
    const cap = capability({ capability_key: 'api:mailbox:fetch-messages', surface: 'api', entry_points: ['POST /v1/fetch'] });
    expect(capabilityOrigins(cap, APP, API)).toEqual([API]);
  });

  it('resolves a bare path on the web surface to the web origin', () => {
    const cap = capability({ capability_key: 'web:inbox:read-thread', surface: 'web', entry_points: ['/inbox'] });
    expect(capabilityOrigins(cap, APP, API)).toEqual([APP]);
  });

  it('prefers an origin the entry point names over the surface fallback', () => {
    const cap = capability({ capability_key: 'web:auth:link-device', surface: 'web', entry_points: ['https://mbx.example.dev/v1/link'] });
    expect(capabilityOrigins(cap, APP, API)).toEqual([API]);
  });

  it('reads past an http method prefix', () => {
    const cap = capability({ capability_key: 'api:mailbox:fetch-messages', surface: 'api', entry_points: ['POST https://mbx.example.dev/v1/fetch'] });
    expect(capabilityOrigins(cap, APP, API)).toEqual([API]);
  });

  // An api capability on a product that serves its API from the same host as
  // the app. Falling back to the web base URL is right here; falling back to
  // nothing would mark it unbounded and therefore reachable.
  it('falls back to the web origin for an api capability when no api base url is configured', () => {
    const cap = capability({ capability_key: 'api:notes:list', surface: 'api', entry_points: ['GET /api/notes'] });
    expect(capabilityOrigins(cap, APP, undefined)).toEqual([APP]);
  });

  // The identity is origin storage in a browser. A command line and a device
  // never touch it, so this rule has no jurisdiction over them.
  it('binds no origin to cli, mobile or background capabilities', () => {
    for (const surface of ['cli', 'mobile', 'background'] as const) {
      expect(capabilityOrigins(capability({ capability_key: `${surface}:x:y`, surface }), APP, API)).toEqual([]);
    }
  });
});

describe('partitionByIdentityReach', () => {
  const web = capability({ capability_key: 'web:inbox:read-thread', surface: 'web', entry_points: ['/inbox'] });
  const api = capability({ capability_key: 'api:mailbox:fetch-messages', surface: 'api', entry_points: ['POST /v1/fetch'] });

  it('keeps capabilities on the identity origin and excludes the rest', () => {
    const reach = partitionByIdentityReach([web, api], [APP], APP, API);
    expect(reach.reachable.map((c) => c.capability_key)).toEqual(['web:inbox:read-thread']);
    expect(reach.unreachable.map((c) => c.capability_key)).toEqual(['api:mailbox:fetch-messages']);
    expect(reach.reason).toContain(API);
  });

  // The regression this module exists for. Without it these results come back
  // as functional failures, and the report tells a customer their API is
  // broken when the platform simply could not sign a request.
  it('states the exclusion as a platform limit, not an observation about the product', () => {
    const reason = partitionByIdentityReach([web, api], [APP], APP, API).reason ?? '';
    expect(reason).toContain('limit of the platform');
    expect(reason).toContain('not an observation');
    expect(reason.startsWith('identity_out_of_reach:')).toBe(true);
  });

  // An anonymous or credentialed run mints nothing, and this rule must not
  // quietly start blocking capabilities for products that have real logins.
  it('leaves every capability reachable when no identity was minted', () => {
    const reach = partitionByIdentityReach([web, api], [], APP, API);
    expect(reach.unreachable).toEqual([]);
    expect(reach.reason).toBeNull();
  });

  it('excludes nothing, and states no reason, when the identity covers the whole batch', () => {
    const reach = partitionByIdentityReach([web], [APP], APP, API);
    expect(reach.reachable).toHaveLength(1);
    expect(reach.reason).toBeNull();
  });

  // Half-testing a capability and scoring the result as a verdict on the whole
  // of it is the same false negative in a smaller box.
  it('excludes a capability that straddles both origins rather than testing the half it can reach', () => {
    const mixed = capability({
      capability_key: 'web:auth:link-device',
      surface: 'web',
      entry_points: ['/link', 'POST https://mbx.example.dev/v1/link'],
    });
    const reach = partitionByIdentityReach([mixed], [APP], APP, API);
    expect(reach.unreachable.map((c) => c.capability_key)).toEqual(['web:auth:link-device']);
  });

  it('does not exclude a cli capability, which never used the identity anyway', () => {
    const cli = capability({ capability_key: 'cli:tool:send', surface: 'cli', entry_points: ['example-app send'] });
    const reach = partitionByIdentityReach([cli], [APP], APP, API);
    expect(reach.unreachable).toEqual([]);
  });

  it('accepts an identity minted on more than one origin', () => {
    const reach = partitionByIdentityReach([web, api], [APP, API], APP, API);
    expect(reach.unreachable).toEqual([]);
  });
});

describe('capabilityRequestTargets', () => {
  it('resolves a relative entry point against the surface origin', () => {
    const cap = capability({
      capability_key: 'api:mailbox:fetch-messages',
      surface: 'api',
      entry_points: ['POST /v1/fetch'],
    });
    expect(capabilityRequestTargets(cap, APP, API)).toEqual([{ origin: API, pathname: '/v1/fetch' }]);
  });

  it('lets an absolute entry point name its own origin', () => {
    const cap = capability({
      capability_key: 'api:prekeys:claim',
      surface: 'api',
      entry_points: [`GET ${API}/v1/prekeys/device-1`],
    });
    expect(capabilityRequestTargets(cap, APP, API)).toEqual([{ origin: API, pathname: '/v1/prekeys/device-1' }]);
  });

  it('drops the query, so a witness matches the endpoint rather than one call to it', () => {
    const cap = capability({
      capability_key: 'api:mailbox:fetch-messages',
      surface: 'api',
      entry_points: ['/v1/fetch?since=7#top'],
    });
    expect(capabilityRequestTargets(cap, APP, API)).toEqual([{ origin: API, pathname: '/v1/fetch' }]);
  });

  it('yields nothing for an entry point that names no path at all', () => {
    // Comprehension also writes prose. There is no request to recognise here,
    // so the capability can never be admitted by a witness — which is the safe
    // direction: it stays blocked rather than being admitted on a guess.
    const cap = capability({
      capability_key: 'api:settings:open',
      surface: 'api',
      entry_points: ['the Settings screen'],
    });
    expect(capabilityRequestTargets(cap, APP, API)).toEqual([]);
  });

  it('yields nothing for a surface origin storage does not scope', () => {
    const cap = capability({ capability_key: 'cli:tool:send', surface: 'cli', entry_points: ['/v1/fetch'] });
    expect(capabilityRequestTargets(cap, APP, API)).toEqual([]);
  });

  it('deduplicates two entry points that name the same endpoint', () => {
    const cap = capability({
      capability_key: 'api:mailbox:fetch-messages',
      surface: 'api',
      entry_points: ['POST /v1/fetch', `POST ${API}/v1/fetch`],
    });
    expect(capabilityRequestTargets(cap, APP, API)).toHaveLength(1);
  });
});

describe('partitionByIdentityReach — deferring instead of blocking when a page can carry the identity', () => {
  const offOrigin = capability({
    capability_key: 'api:mailbox:fetch-messages',
    surface: 'api',
    entry_points: ['POST /v1/fetch'],
  });
  const onOrigin = capability({ capability_key: 'web:inbox:read-thread', surface: 'web', entry_points: ['/inbox'] });

  it('removes the off-origin capability from the batch when no page is available', () => {
    const reach = partitionByIdentityReach([onOrigin, offOrigin], [APP], APP, API, false);

    expect(reach.reachable.map((c) => c.capability_key)).toEqual(['web:inbox:read-thread']);
    expect(reach.unreachable.map((c) => c.capability_key)).toEqual(['api:mailbox:fetch-messages']);
    expect(reach.deferred).toEqual([]);
    expect(reach.reason).toContain('identity_out_of_reach');
  });

  it('keeps it in the batch when one is, and defers the verdict', () => {
    const reach = partitionByIdentityReach([onOrigin, offOrigin], [APP], APP, API, true);

    expect(reach.reachable.map((c) => c.capability_key)).toEqual([
      'web:inbox:read-thread',
      'api:mailbox:fetch-messages',
    ]);
    expect(reach.unreachable).toEqual([]);
    expect(reach.deferred.map((c) => c.capability_key)).toEqual(['api:mailbox:fetch-messages']);
    // Nothing is blocked up front, so there is nothing to say up front. The
    // reason is produced after the batch, from what actually answered.
    expect(reach.reason).toBeNull();
  });

  it('records which origins a deferred capability has to be witnessed on', () => {
    const reach = partitionByIdentityReach([offOrigin], [APP], APP, API, true);
    expect(reach.deferredOffOrigins.get('api:mailbox:fetch-messages')).toEqual([API]);
  });

  it('defers nothing when every capability is already on the identity origin', () => {
    const reach = partitionByIdentityReach([onOrigin], [APP], APP, API, true);
    expect(reach.deferred).toEqual([]);
    expect(reach.reason).toBeNull();
  });

  it('leaves a run with no minted identity alone, page context or not', () => {
    const reach = partitionByIdentityReach([onOrigin, offOrigin], [], APP, API, true);
    expect(reach.reachable).toHaveLength(2);
    expect(reach.deferred).toEqual([]);
    expect(reach.unreachable).toEqual([]);
  });
});

describe('deferredCapabilityReached', () => {
  const fetchMessages = capability({
    capability_key: 'api:mailbox:fetch-messages',
    surface: 'api',
    entry_points: ['POST /v1/fetch'],
  });
  const witnessOf = (...keys: string[]) => ({ has: (origin: string, pathname: string) => keys.includes(`${origin}${pathname}`) });

  it('admits a capability whose own endpoint answered', () => {
    expect(
      deferredCapabilityReached(fetchMessages, [API], APP, API, witnessOf(`${API}/v1/fetch`)),
    ).toBe(true);
  });

  it('refuses one whose endpoint was never called', () => {
    expect(deferredCapabilityReached(fetchMessages, [API], APP, API, witnessOf())).toBe(false);
  });

  it('refuses one witnessed only by a neighbouring endpoint on the same origin', () => {
    // The health check answers everybody. Letting it speak for the gated
    // endpoint beside it is exactly the false negative this rule exists to
    // prevent, rebuilt out of evidence instead of assumption.
    expect(
      deferredCapabilityReached(fetchMessages, [API], APP, API, witnessOf(`${API}/healthz`)),
    ).toBe(false);
  });

  it('requires every off-origin, not just one, for a capability that straddles two', () => {
    const straddles = capability({
      capability_key: 'api:mailbox:relay',
      surface: 'api',
      entry_points: [`POST ${API}/v1/fetch`, 'POST https://turn.example.dev/v1/allocate'],
    });
    expect(
      deferredCapabilityReached(straddles, [API, 'https://turn.example.dev'], APP, API, witnessOf(`${API}/v1/fetch`)),
    ).toBe(false);
    expect(
      deferredCapabilityReached(
        straddles,
        [API, 'https://turn.example.dev'],
        APP,
        API,
        witnessOf(`${API}/v1/fetch`, 'https://turn.example.dev/v1/allocate'),
      ),
    ).toBe(true);
  });

  it('admits a capability with no off-origins at all', () => {
    expect(deferredCapabilityReached(fetchMessages, [], APP, API, witnessOf())).toBe(true);
  });
});

describe('identityOutOfReachReason', () => {
  it('names both the identity origin and where the capability was reached', () => {
    const reason = identityOutOfReachReason([APP], [API], false);
    expect(reason.startsWith('identity_out_of_reach:')).toBe(true);
    expect(reason).toContain(APP);
    expect(reason).toContain(API);
  });

  it('says whether the platform declined to try or tried and could not', () => {
    // The difference a reader needs to decide whether to trust a coverage gap.
    expect(identityOutOfReachReason([APP], [API], false)).not.toContain("from inside the product's own page");
    expect(identityOutOfReachReason([APP], [API], true)).toContain("from inside the product's own page");
  });
});

// ADR 0051. A capability that names its own attested origin is reached there,
// not at its surface's default — and the reason a run gives for not testing it
// has to name the origin the identity actually failed to cover. Naming
// mbx.example.dev for a capability served from bootstrap.example.dev is a
// sentence a reader would act on and be wrong.
//
// The outcome for these two capabilities is the same either way (both are off
// the identity's origin, both blocked). What changes is whether the run tells
// the truth about where.
describe('capabilityOrigins — a capability that names its own origin (ADR 0051)', () => {
  const BOOTSTRAP = 'https://bootstrap.example.dev';

  it('is reached at its own origin, not at the API default for its surface', () => {
    const origins = capabilityOrigins(
      capability({ capability_key: 'api:discovery:read-params', surface: 'api', entry_points: ['GET /v1/params'] }),
      APP,
      API,
      new Map([['api:discovery:read-params', BOOTSTRAP]]),
    );
    expect(origins).toEqual([BOOTSTRAP]);
  });

  it('leaves a capability that names none exactly where it was', () => {
    const origins = capabilityOrigins(
      capability({ capability_key: 'api:mailbox:fetch', surface: 'api', entry_points: ['POST /v1/fetch'] }),
      APP,
      API,
      new Map([['api:discovery:read-params', BOOTSTRAP]]),
    );
    expect(origins).toEqual([API]);
  });

  // An entry point that spells out an absolute URL is more specific than the
  // capability-level origin, and stays the winner.
  it('still lets an absolute entry point name its own origin', () => {
    const origins = capabilityOrigins(
      capability({ capability_key: 'api:blog:view-contract', surface: 'api', entry_points: [`GET ${APP}/contract`] }),
      APP,
      API,
      new Map([['api:blog:view-contract', BOOTSTRAP]]),
    );
    expect(origins).toEqual([APP]);
  });

  it('names the right origin in the blocked reason a partition produces', () => {
    const reach = partitionByIdentityReach(
      [capability({ capability_key: 'api:discovery:read-params', surface: 'api', entry_points: ['GET /v1/params'] })],
      [APP],
      APP,
      API,
      false,
      new Map([['api:discovery:read-params', BOOTSTRAP]]),
    );
    expect(reach.unreachable).toHaveLength(1);
    expect(reach.reason).toContain(BOOTSTRAP);
    expect(reach.reason).not.toContain(API);
  });

  it('changes nothing when no capability names an origin, which is every single-origin product', () => {
    const capabilities = [capability({ capability_key: 'api:mailbox:fetch', surface: 'api', entry_points: ['POST /v1/fetch'] })];
    expect(partitionByIdentityReach(capabilities, [APP], APP, API, false)).toEqual(
      partitionByIdentityReach(capabilities, [APP], APP, API, false, new Map()),
    );
  });
});
