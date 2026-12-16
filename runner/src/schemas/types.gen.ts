/**
 * generated from runner/src/schemas — do not edit.
 *
 * Source schemas: runner/src/schemas/capability_map.schema.json, runner/src/schemas/dimension_result.schema.json, runner/src/schemas/finding.schema.json, runner/src/schemas/handoff.schema.json
 *
 * Regenerate with `make generate` (json-schema-to-typescript). This file
 * is consumed identically by runner/ and frontend/ — see
 * docs/CONVENTIONS.md ("TypeScript interfaces are generated from the
 * same JSON Schemas, never hand-typed"). Hand-editing this file is
 * forbidden: changes belong in the JSON Schema listed above.
 */
/* eslint-disable */
/**
 * Output of Phase 1 comprehension (PRD Appendix A, FR-1.*). Structured inventory of every user-facing capability the comprehension agent found, plus the detected stack. Emitted via outputFormat: { type: 'json_schema' } — see docs/CONVENTIONS.md hard invariant 2.
 */
export interface CapabilityMap {
  /**
   * Plain-language summary of what the product does, derived from README/docs/code.
   */
  product_summary: string;
  detected_stack: {
    languages?: string[];
    frameworks?: string[];
    /**
     * FR-1.3 — detected auth mechanism.
     */
    auth_mechanism?: 'magic_link' | 'password' | 'oauth' | 'webauthn' | 'sso' | 'none' | 'unknown';
    /**
     * FR-1.3 — detected payment provider.
     */
    payment_provider?: 'stripe' | 'paddle' | 'lemonsqueezy' | 'paypal' | 'none' | 'unknown';
    /**
     * FR-1.4 — third-party dependencies that will need sandbox credentials or stubbing.
     */
    third_party_deps?: string[];
  };
  capabilities: Capability[];
  /**
   * Capabilities present in `capabilities` that are implemented but absent from the target's committed API/route schema (e.g. openapi.yaml) — named individually so schema-only enumeration sources (FR-1.8) have a known miss to catch. Optional: only meaningful for hand-built ground-truth maps (samples/ground-truth/*.json, NFR-15); the runner's live comprehension phase never emits this, since it has no independent way to know what it missed at authoring time.
   */
  undocumented_operations?: UndocumentedOperation[];
  /**
   * Defects a ground-truth author deliberately planted in a fixture target (samples/target-*), named individually with the capability, dimension and expected severity a correct run should find them at — the answer key `finding.schema.json` output is compared against for a fixture. Optional: only meaningful for hand-built ground-truth maps; the runner's live comprehension phase never emits this.
   */
  planted_defects?: PlantedDefect[];
}
/**
 * A single capability entry. FR-1.6.1: provenance, provenance_actor and provenance_at are set by the platform, never by the comprehension agent, and are mandatory on every capability so the scoring denominator is always attributable.
 */
export interface Capability {
  /**
   * Stable slug in the documented form surface:group:verb-noun (§6.6) — lowercase, hyphen-separated, no HTTP method, no whitespace anywhere in the key. This is the capability's identity, not its route: an HTTP method and a request path (e.g. "POST /api/auth/logout") must never appear as the group segment — put them in entry_points/location instead. The pattern still tolerates a leading/embedded '/' in the group segment (e.g. "web:/login:magic-link-signin") only for backward compatibility with capability maps captured before this constraint existed; new comprehension output must use a plain group name (e.g. "auth", "notes"), never a path.
   */
  capability_key: string;
  name: string;
  description?: string;
  surface: 'web' | 'api' | 'cli' | 'mobile' | 'background';
  /**
   * Where this capability is actually reached — an HTTP method and path ("GET /app/export"), a source location ("backend/cmd/scheduler/main.go"), a CLI command, or a GraphQL operation name. Required, and at least one, because it is the only field phase 1.8 can match a capability against: recall_estimate is mapped ÷ (mapped + independently-discovered unmapped), and a capability carrying no entry point is unreachable by every one of the five discovery sources. Making it optional does not produce a smaller recall number, it produces a false one — a map that omitted it on all 48 capabilities reported 0% recall against a real product, which then flagged low_confidence_map on a premise that was never measured. capability_key is not a substitute: §6.6 requires its middle segment to be a plain group name ("auth", "seats"), never a route.
   *
   * @minItems 1
   */
  entry_points: [string, ...string[]];
  user_roles?: string[];
  /**
   * Drives the §6.5 Product Score criticality weighting (critical=4, high=3, medium=2, low=1).
   */
  criticality: 'critical' | 'high' | 'medium' | 'low';
  /**
   * What it should do, derived from code + docs.
   */
  intended_behavior: string;
  /**
   * Testable assertions.
   *
   * @minItems 1
   */
  acceptance_criteria: [string, ...string[]];
  /**
   * Where it's documented, if anywhere.
   */
  doc_references?: string[];
  /**
   * stripe, email, s3, third-party, ...
   */
  dependencies?: string[];
  /**
   * FR-1.2 — false = inferred from code but not corroborated by docs or tests.
   */
  confirmed?: boolean;
  /**
   * ADR 0051 — the origin this capability is actually served from, when that is not the project's default. Omit it (do not write an empty string) for every capability on a single-origin product, which is most of them. entry_points carries the path and nothing about the host, so without this field a capability has no way to say it lives somewhere else: run e315b7bb probed Example's discovery, relay, blog and invite services at the project's one api_base_url and filed four High-severity findings against services it never reached. Write it only from repository evidence you actually read — a listener address, a deployment manifest, an ingress rule, a service's own config — never from a guess about a subdomain. scheme://host[:port] only: a bare host or a path is rejected here rather than promoted, because the promotion is where a wrong host would come from. An origin the project has not attested is demoted to the default and disclosed, not dialed (capabilities.ResolveOrigin), so this field can widen what is measured but never what may be reached.
   */
  origin?: string;
  /**
   * ADR 0051 — how this capability's service is reached. Omit or "http" for anything an HTTP request can exercise, which is the default and the common case. "non_http" is a fact about the product, not about the runner: a raw TCP listener, an event-driven function with no endpoint, a queue consumer — something no HTTP request could ever exercise however capable the runner becomes. It is not for an endpoint you merely could not reach, and it is not for a service whose only HTTP surfaces are /metrics and /healthz if the capability itself is one of those. A non_http capability is blocked with a stated reason before a testing batch is built for it, so marking one costs it its measurement; leaving one unmarked costs a full producer turn per dimension inventing a failure for an API that does not exist.
   */
  protocol?: 'http' | 'non_http';
  /**
   * Whether exercising this capability needs a logged-in session. A fact about the product, like "protocol" above, not about what the runner managed to obtain. "no" means an anonymous caller can reach it and get the real behaviour — a marketing page, a public pricing endpoint, a health check, a calculator that posts to a public route, the endpoint that *requests* a sign-in link. "yes" means an anonymous caller is turned away rather than served: 401, 403, or a redirect to the logon page. "unknown" is the honest answer when the source does not settle it, and is what an omitted field means. Read it off the code that guards the route — the middleware, the route group, the guard on the component — and not off how private the feature sounds. What it is used for: when a run is asked to authenticate and cannot, the capabilities marked "no" are still exercised against the live product instead of the whole map becoming coverage gaps. Both errors cost something real and they are not symmetric. Marking a gated capability "no" makes an anonymous run attempt it, and the rejection has to be recognised as a rejection rather than scored as a defect in the customer's product. Marking a public one "yes" or leaving it unknown costs it its measurement whenever the login is the thing that failed.
   */
  requires_session?: 'yes' | 'no' | 'unknown';
  /**
   * FR-1.6.1. user_removed is a soft exclusion: the capability is retained and visible, excluded from scoring.
   */
  provenance: 'auto' | 'user_added' | 'user_edited' | 'user_removed';
  /**
   * User id for any non-auto provenance, or 'system' for auto.
   */
  provenance_actor: string;
  provenance_at: string;
  /**
   * Required when provenance = user_removed (FR-1.6.1).
   */
  exclusion_reason?: string;
  /**
   * Other capability_key spellings that denote this same real capability, so a live run that named it differently still counts as having found it (NFR-15 recall, NFR-14 finding identity) — matched verbatim by backend/cmd/harness/identity.go's capabilityIsMapped, never by lowercasing, substring or any fuzzy heuristic. Written from two places. A hand-built ground-truth map (samples/ground-truth/*.json) lists the spellings live runs have actually used, like `undocumented_operations` and `planted_defects` above. A live run adds one entry of its own when key resolution (ADR 0043) rewrites a proposed key onto the name the project already uses — the proposed spelling is kept here, so a key already written into a log line or an older report still resolves. A run still never invents an alias it did not itself propose.
   */
  aliases?: string[];
}
/**
 * One capability a ground-truth author confirmed is real and implemented but deliberately left out of the target's schema/doc artifact, to give recall measurement a known miss.
 */
export interface UndocumentedOperation {
  /**
   * Must match the capability_key of an entry in `capabilities`.
   */
  capability_key: string;
  /**
   * The operation as actually implemented, e.g. "DELETE /v1/customers/{id}".
   */
  operation: string;
  /**
   * Why it's undocumented, if known — planted deliberately vs. a real oversight.
   */
  reason?: string;
}
/**
 * One deliberately-introduced defect in a fixture target, with the capability, dimension and severity a correct run's Finding should carry.
 */
export interface PlantedDefect {
  /**
   * Must match the capability_key of an entry in `capabilities`.
   */
  capability_key: string;
  /**
   * Same enum as finding.schema.json's dimension — this run scores functional and reliability (D1/D2) only, per PRD phasing, but the field is unrestricted for forward-compatibility.
   */
  dimension: 'functional' | 'reliability' | 'usability' | 'documentation' | 'visual' | 'performance' | 'security';
  /**
   * Same enum as finding.schema.json's severity — the severity a correct run's Finding for this defect should carry.
   */
  expected_severity: 'critical' | 'high' | 'medium' | 'low';
  /**
   * One-line description of the defect.
   */
  summary: string;
  /**
   * How to trigger it, e.g. a curl command — see the target's README.md for the full reproduction.
   */
  reproduction?: string;
  /**
   * Stable identity for this defect, used by NFR-14 finding stability so repeat runs that describe the same real defect are counted as the same finding. Unlike capability_key it is not a namespaced triple and never appears on the wire — it exists only to give the entry a name `aliases` can point at. Optional: only meaningful for hand-built ground-truth maps (samples/ground-truth/*.json).
   */
  defect_key?: string;
  /**
   * The `finding_type` strings live runs have actually used for this same defect. finding_type is free text, so five repeat runs name one defect five ways ("panic-on-empty", "create-note-500-empty", "unhandled-empty-input", …). These once WERE defect identity; since #218 they are not. A finding resolves to the planted defect on the ground-truth capability it names, structurally, with nothing any run authored in the key — because this list was measured against a corpus generation it predates and resolved almost none of it (docs/adr/0056-a-defect-is-identified-by-its-capability.md). What is left here is a tiebreak, consulted by backend/cmd/harness/identity.go only where two planted defects share one capability and the capability therefore cannot say which is which; everywhere else these entries are inert, and a run credited with a defect was credited without them. Matched verbatim, never by lowercasing, substring or any fuzzy heuristic, and an alias claimed by two defects on one capability is a hard error rather than a last-wins. The empty string is a legal entry and is now redundant: a run that emitted no finding_type at all still resolves, because the capability is what identifies the defect. Optional: only meaningful for hand-built ground-truth maps; the runner's live testing phase never emits it.
   */
  aliases?: string[];
}

/**
 * Per-capability, per-dimension score emitted by a scoring specialist (PRD Appendix C, FR-4.* /FR-6.*). Emitted via outputFormat: { type: 'json_schema' } — see docs/CONVENTIONS.md hard invariant 2. score is a model-authored input only; the arithmetic that turns it into a Product Score is Go-only in internal/scoring (hard invariant 1).
 */
export interface DimensionResult {
  /**
   * The capability this result was scored against — must match a capability_key from the Capability Map.
   */
  capability_key: string;
  dimension: 'functional' | 'reliability' | 'usability' | 'documentation' | 'visual' | 'performance' | 'security';
  score: number;
  /**
   * How this result was arrived at. `blocked` excludes it from scores and reports it as a coverage gap (hard invariant 6). `not_applicable` also excludes it from scores but is NOT a coverage gap: it says the dimension cannot exist for this capability's surface, which is a property of the capability rather than a shortfall of the run. The distinction is not the producer's to make freely — internal/scoring.applicability holds a deterministic (dimension x surface) matrix, and a not_applicable claimed for a pair that matrix says IS measurable is rewritten to blocked before it reaches the score. See docs/adr/0041-not-applicable-is-not-a-coverage-gap.md.
   */
  confidence: 'tested' | 'partial' | 'inferred' | 'blocked' | 'not_applicable';
  /**
   * Why this result carries no score. Required when confidence = blocked or not_applicable. The field keeps its name for wire compatibility; read it as "reason there is no score", not as "the product blocked us".
   */
  blocked_reason?: string;
  rationale: string;
  scenarios_run?: number;
  finding_fingerprints?: string[];
}

/**
 * A single defect surfaced during Phase 2-4 testing (PRD Appendix B, FR-3.*). Emitted via outputFormat: { type: 'json_schema' } — see docs/CONVENTIONS.md hard invariant 2. evidence has minItems 1 and recommendation is required (FR-3.2, FR-6.3) so both are enforced at the tool-call layer, not by post-hoc validation. FR-3.3: source = reproduced additionally requires a non-empty reproduction_steps (see the if/then below); source = unconfirmed is how a suspected defect that never reproduced is recorded instead of being filed as a scored finding.
 */
export interface Finding {
  /**
   * The capability this finding was raised against — must match a capability_key from the Capability Map.
   */
  capability_key: string;
  dimension: 'functional' | 'reliability' | 'usability' | 'documentation' | 'visual' | 'performance' | 'security';
  /**
   * Kebab-case class, used in the raw (identity-sensitive) fingerprint. Optional, and deliberately so: it is free text, 17 of the 134 findings in the committed corpus carry none, and three whole recorded runs emitted none for any finding. #218 asked whether it should therefore be required, and the answer is no — NFR-14 no longer resolves a finding to a planted defect through this field, but through the ground-truth capability the finding names (docs/adr/0056-a-defect-is-identified-by-its-capability.md). A field the measurement does not need is not one to start rejecting a run over.
   */
  finding_type?: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  title: string;
  /**
   * Concrete consequence for a real user.
   */
  user_impact: string;
  location: Location;
  expected_behavior: string;
  observed_behavior: string;
  /**
   * @minItems 1
   */
  reproduction_steps?: [string, ...string[]];
  /**
   * @minItems 1
   */
  evidence: [EvidenceItem, ...EvidenceItem[]];
  recommendation: Recommendation;
  cause?: Cause;
  effort_estimate?: 'S' | 'M' | 'L';
  /**
   * FR-3.3: a suspected defect that could not be reproduced is recorded as source unconfirmed, not as a scored finding — see docs/CONVENTIONS.md hard invariant 6 sibling rule enforced in internal/scoring.Score, which excludes it from dimension scoring and reports it separately.
   */
  source?: 'reproduced' | 'specialist' | 'simulated_persona' | 'static_analysis' | 'unconfirmed';
  confidence?: 'tested' | 'partial' | 'inferred';
}
export interface Location {
  kind: 'file' | 'route' | 'endpoint' | 'component' | 'doc' | 'command';
  value: string;
  line?: number;
}
export interface EvidenceItem {
  kind: 'screenshot' | 'log' | 'api_response' | 'test_output' | 'doc' | 'email';
  ref: string;
  caption?: string;
  /**
   * Whether ref names an artifact this run actually captured and handed off. NOT model-authored: this schema is the model's output format, so the field is settable in a model response, and the runner therefore overwrites it unconditionally at hand-off from the evidence recorder (see runner/src/evidence/reconcile.ts). A model-supplied value is discarded for the same reason a model-supplied sha256 is — a claim a caller makes about its own content proves nothing. Absent means the run predates this check, which is not the same fact as false and must not be rendered as one.
   */
  captured?: boolean;
}
/**
 * Specific fix. Must name a location and a target behavior (FR-6.3). A recommendation that names a mechanism ("handle the downstream failure", "validate the id") is a claim about the cause and must be supported by a `cause` object; without one, recommend the observable outcome instead of a mechanism nobody established.
 */
export interface Recommendation {
  /**
   * The specific fix to apply.
   */
  summary: string;
  /**
   * Where the fix belongs — must name a non-empty location.
   */
  location: string;
  /**
   * The behavior the fix should produce.
   */
  target_behavior?: string;
}
/**
 * Why the defect happens, and how that was arrived at — two questions that a finding used to answer as one. A self-test run reproduced two real 500s and then reported that one endpoint "panics" (it does not) and that the other needed "explicit ID validation" (the id is never read); both sentences sat in the same fields, and read in the same confident register, as the reproduction that was true. The observation and the explanation come from completely different places — one from a response this run received, the other from code it may not have opened — and this object is where the second one goes, carrying its own provenance. Omit it entirely rather than guessing: a finding with no cause is a finding that reproduces, which is worth filing on its own.
 */
export interface Cause {
  /**
   * What makes the defect happen.
   */
  statement: string;
  /**
   * code_read: you opened the code in the mounted repository and this is what it does — evidence_ref is then required and must cite the excerpt. conjecture: this is inference from observed behaviour and has not been checked against the source. A conjecture is rendered to the reader as one; it is not a lesser finding, it is an honest one.
   */
  basis: 'code_read' | 'conjecture';
  /**
   * The evidence_id of a captured code excerpt supporting this statement. Required when basis is code_read, and must appear in this finding's own evidence array.
   */
  evidence_ref?: string;
}

/**
 * The wire subset of runner/src/pipeline.ts's HandoffPayload that POST /internal/runs/{id}/results (backend/internal/runs/service.go's IngestResults) actually decodes and scores from — capability_map, dimension_results, findings and unconfirmed_observations (each validated by its own canonical schema: capability_map.schema.json, dimension_result.schema.json, finding.schema.json) plus run_mode, this task's addition. run_mode is computed by the runner from which concrete SdkClient actually executed the run (sdk/client.ts's `mode`), never from config intent such as whether ANTHROPIC_API_KEY happened to be set, so a Score Integrity block can never be shown without disclosing whether a model ran. additionalProperties is true because the full posted HandoffPayload also carries fields this endpoint has no use for yet (run_id, status, termination_reason, recall, budget, degraded_phases, ...) — see backend/internal/runs/service.go's resultsPayload doc comment.
 */
export interface HandoffResult {
  capability_map: {
    /**
     * Each item validates against capability_map.schema.json's own capabilities item shape — not re-declared here to avoid two sources of truth for the same shape.
     */
    capabilities: any[];
  };
  /**
   * Each item validates against dimension_result.schema.json.
   */
  dimension_results: any[];
  /**
   * Each item validates against finding.schema.json.
   */
  findings: any[];
  /**
   * Findings with source = unconfirmed (FR-3.3) — each item also validates against finding.schema.json.
   */
  unconfirmed_observations: any[];
  /**
   * Whether this run actually dispatched a live model call ('live') or replayed a recorded fixture ('replay') — a runner-computed fact about execution, never a caller-supplied intent. Required: the control plane must never persist or score a hand-off that doesn't disclose it.
   */
  run_mode: 'live' | 'replay';
  /**
   * Which sandbox implementation executed this run's repository-supplied code, and what it did and did not isolate — a runner-computed fact about execution, never a caller-supplied claim, exactly as run_mode is. Required: PRD §8.3's AR-1…AR-10 land in stages (docs/adr/0038), and a partial implementation is worse than none if it lets a report imply an isolation property the run did not have, so a hand-off that does not disclose which sandbox ran it cannot be read safely.
   */
  sandbox: {
    /**
     * Names the implementation — 'local-process', 'podman', 'kubernetes-job'.
     */
    kind: string;
    /**
     * Plain statement of what this implementation isolates and what it does not. 'local-process' begins 'None.' — both fields are required because a kind on its own is the shape that licenses a claim by omission: a reader who sees 'podman' supplies the isolation themselves.
     */
    isolation: string;
    [k: string]: any;
  };
  /**
   * Exchanges the recording HTTP tool captured during testing, redacted and content-hashed — the bytes a finding's evidence[].ref points at. The runner performs these requests itself (runner/src/tools/http-capture.ts); the model receives an evidence_id and may cite it, but never supplies content, so an artifact is captured rather than narrated. Empty when no target was provisioned.
   */
  evidence?: {
    /**
     * First 32 hex chars of sha256 — content-addressed, so identical captures collapse to one artifact.
     */
    evidence_id: string;
    /**
     * Which capture path produced this. This list is what the runner can actually capture and finding.schema.json's is what a model may cite; they are now the same list. They were not: #212 left `log` citable with no producer because removing it would have dropped 14 corpus findings and moved published NFR figures, and it stayed that way until runner/src/tools/console-capture.ts gave it one. Narrower remains the only direction a gap may open — a kind the runner emits and no finding may cite is an artifact nothing can reference.
     */
    kind: 'api_response' | 'screenshot' | 'test_output' | 'doc' | 'email' | 'log';
    /**
     * Over the artifact's decoded bytes after redaction, i.e. over exactly what will be served — not over body's transport encoding. The control plane recomputes it and refuses any artifact that disagrees.
     */
    sha256: string;
    content_type: string;
    size_bytes: number;
    captured_at: string;
    summary?: string;
    /**
     * The artifact, encoded per `encoding`.
     */
    body: string;
    /**
     * How body encodes the artifact. Absent means utf8, so hand-offs posted before binary evidence existed stay valid. A PNG cannot travel as a JSON string unencoded — raw image bytes become replacement characters, which would then be faithfully hashed and stored as a corrupt artifact.
     */
    encoding?: 'utf8' | 'base64';
    /**
     * Present, and only ever true, when this artifact once named a call and no longer does: a later capture produced byte-identical bytes from a different action, so the recorder withdrew the attribution rather than pick a winner (runner/src/evidence/recorder.ts). Without it an absent `call` carries two facts a reader cannot separate — the runner never recorded one (a browser page, a hand-off older than the field), and the runner recorded two and refused to choose. #340 is the second read as the first. Absent is the ordinary case and says nothing was withdrawn.
     */
    call_withdrawn?: true;
    /**
     * The target interaction the runner performed to obtain this artifact, recorded at the point of the call and never model-authored — see runner/src/evidence/recorder.ts. This is what makes a finding's reproduction checkable: reproduction_steps is the model's account of what it did, and until now nothing held the record it could be read against. Absent when the run predates this field, or when two different calls produced byte-identical artifacts and the recorder therefore withdrew the attribution rather than guessing. Deliberately carries no headers: the request headers hold the run's session and injected credentials, and this field is rendered verbatim rather than redacted.
     */
    call?: {
      /**
       * Absent for a screenshot — a rendered page has a path but no method of its own.
       */
      method?: string;
      /**
       * Path and query on the target, as resolved by the runner.
       */
      path: string;
      /**
       * Response status. Absent for a screenshot.
       */
      status?: number;
      /**
       * Whether the run's session travelled with the call — the difference between a reproduction that works and one that 401s, carried without carrying the credential itself.
       */
      authenticated?: boolean;
    };
  }[];
  /**
   * FR-8.1 — the configuration this run actually enforced: which scope preset, which ceilings, and how many of the mapped capabilities that preset selected. Stamped by runner/src/scope.ts and persisted on the run, so a project edited afterwards cannot rewrite what the run says it did. Optional: hand-offs posted before this field existed omit it, and 'not recorded' must stay distinguishable from 'selected nothing'.
   */
  effective_config?: {
    scope_preset?: string | null;
    max_budget_usd?: number;
    max_turns?: number | null;
    timebox_minutes?: number | null;
    capabilities_mapped?: number;
    capabilities_selected?: number;
    capabilities_out_of_scope?: number;
    selected_criticality?: string | null;
  };
  [k: string]: any;
}
