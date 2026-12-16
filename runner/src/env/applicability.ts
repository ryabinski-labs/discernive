/**
 * The runner's reader of `schemas/applicability.json` — which of the seven
 * dimensions can exist for a capability reached through each surface.
 *
 * A producer needs this to say the right thing about a capability it cannot
 * touch, and the two things it might mean are not interchangeable. The visual
 * probe handed an HTTP endpoint and the performance probe handed the same
 * endpoint both come back empty; the first found nothing because an endpoint
 * renders nothing, and the second found nothing because our probe drives a
 * browser. Reported identically — which is what every producer prompt asked
 * for until now — the second disappears from the platform's list of its own
 * remaining work, and the first is counted against the product as a coverage
 * gap. A self-test run filed 123 of its 237 gaps that way.
 *
 * The table is JSON rather than a constant here because
 * `backend/internal/scoring/applicability.go` enforces the same cells and the
 * two must never drift: a producer reading a laxer table than the scorer is
 * a producer with an escape hatch, which is the one thing the scorer's
 * normalisation exists to close.
 */
import type { Capability, DimensionResult } from '../schemas/index.js';
import table from '../schemas/applicability.json' with { type: 'json' };

type Dimension = DimensionResult['dimension'];
type Surface = Capability['surface'];

interface ApplicabilityTable {
  readonly surfaces: readonly string[];
  readonly dimensions: Readonly<Record<string, { readonly not_applicable_on: readonly string[]; readonly why: string }>>;
}

const TABLE = table as unknown as ApplicabilityTable;

/**
 * Whether `dimension` can be measured against `surface` at all.
 *
 * An unknown dimension or surface reports `true`, matching the Go side: a pair
 * nobody has classified is one the run still owes an answer for, so a new
 * surface under-reports visibly rather than excusing itself silently.
 */
export function isApplicable(dimension: Dimension, surface: Surface): boolean {
  const entry = TABLE.dimensions[dimension];
  if (entry === undefined) {
    return true;
  }
  return !entry.not_applicable_on.includes(surface);
}

/** Why a dimension does not exist on a surface — the sentence a producer prompt quotes. */
export function inapplicabilityRationale(dimension: Dimension): string {
  return TABLE.dimensions[dimension]?.why ?? '';
}

/**
 * Splits the capabilities a producer cannot reach into the two kinds that must
 * not be reported alike.
 *
 * `inapplicable` is what `not_applicable` is for: the dimension does not exist
 * here, nothing was missed, and no re-run will change it. `unreachable` is a
 * genuine gap — the dimension is real and this run's tooling could not get to
 * it — and stays `blocked`, where a reader can see it and we can be held to
 * it.
 */
export function partitionUnreachable<T extends { readonly surface: Surface }>(
  dimension: Dimension,
  capabilities: readonly T[],
): { inapplicable: T[]; unreachable: T[] } {
  const inapplicable: T[] = [];
  const unreachable: T[] = [];
  for (const capability of capabilities) {
    if (isApplicable(dimension, capability.surface)) {
      unreachable.push(capability);
    } else {
      inapplicable.push(capability);
    }
  }
  return { inapplicable, unreachable };
}

/**
 * The prompt block a producer appends for capabilities it cannot assess,
 * written once here so all four producers say the same thing in the same
 * words — the run that prompted this change had three producers describing
 * one situation three ways, one of them with the single word "api".
 *
 * Returns an empty string when there is nothing to say, so a caller can
 * splice it into a line list and let the existing `filter` drop it.
 */
export function unassessableCapabilitiesPrompt(
  dimension: Dimension,
  capabilities: readonly { readonly capability_key: string; readonly surface: Surface }[],
  probeDescription: string,
): string {
  const { inapplicable, unreachable } = partitionUnreachable(dimension, capabilities);
  const blocks: string[] = [];

  if (inapplicable.length > 0) {
    blocks.push(
      [
        `The following capabilities have no ${dimension} to measure — not because this run could not reach them, but because the dimension does not exist for their surface. ${inapplicabilityRationale(dimension)}`,
        '',
        `Emit \`confidence: "not_applicable"\` for each, with a \`blocked_reason\` naming its surface. Do NOT use \`"blocked"\`: blocked means this run owed a measurement and failed to deliver it, and these are measurements nobody owes.`,
        inapplicable.map((capability) => `- \`${capability.capability_key}\` (${capability.surface})`).join('\n'),
      ].join('\n'),
    );
  }

  if (unreachable.length > 0) {
    blocks.push(
      [
        `The following capabilities DO have a ${dimension} worth measuring, and ${probeDescription} cannot reach them. That is a gap in this platform, not a property of the product.`,
        '',
        `Emit \`confidence: "blocked"\` for each, with a \`blocked_reason\` saying which check was unavailable and why. Do NOT use \`"not_applicable"\`: the dimension is real here, and calling it inapplicable would erase our own remaining work from the coverage number.`,
        unreachable.map((capability) => `- \`${capability.capability_key}\` (${capability.surface})`).join('\n'),
      ].join('\n'),
    );
  }

  return blocks.join('\n\n');
}
