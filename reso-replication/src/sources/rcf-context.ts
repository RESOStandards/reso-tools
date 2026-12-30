/**
 * The `@reso.context` check, ported from the earlier validator with its messages unchanged.
 *
 * RESO Common Format, quoting the IANA `reso` URN registration, gives a payload's context as
 * `urn:reso:metadata:{version}:resource:{resource-name}`, with a lowercase resource name. Further segments are
 * additional parameters and are accepted; a `field` element names a field, not a payload, and is no payload context.
 *
 * Severity follows how the payload was obtained, never whether the annotation is present:
 * - `rcf`: the context is the only model identifier an RCF payload has. Absent, malformed, or disagreeing with the run's
 *   version or resource is an error.
 * - `transport`: a page read from a Web API. The context is optional until Data Dictionary 3.0; when present and wrong
 *   it is a warning until 3.0, and an error from 3.0, when it is also required.
 *
 * One difference from the earlier check: with no run version, a context's version is not compared with a list of
 * known Data Dictionary versions. An RCF run takes its version from the first payload that names one, so a run with no
 * version is one in which no payload names a version, and each of those payloads is already an error.
 */

import type { Acquisition, Violation } from '../validate/schema.js';

/** The Data Dictionary version from which every payload MUST carry its context. */
export const CONTEXT_REQUIRED_FROM_DD_VERSION = '3.0';

/** The field a context finding is reported under. */
export const CONTEXT_FIELD = '@reso.context';

export const CONTEXT_MESSAGES = {
  required: 'RCF payloads MUST carry "@reso.context" (urn:reso:metadata:{version}:resource:{resource-name})',
  requiredTransport: `The "@reso.context" annotation MUST be present on every payload from Data Dictionary ${CONTEXT_REQUIRED_FROM_DD_VERSION} (urn:reso:metadata:{version}:resource:{resource-name})`,
  malformed: 'The "@reso.context" value MUST be urn:reso:metadata:{version}:resource:{resource-name} with a lowercase resource name',
  versionMismatch: 'The "@reso.context" version does not match the run version',
  resourceMismatch: 'The "@reso.context" resource does not match the requested resource'
} as const;

const RESOURCE_NAME = /^[a-z][a-z0-9_]*$/;

/** The major.minor of a version in any of its forms ('2.1', '2.1.0', 'v2.1'); undefined when it has none. */
export const majorMinor = (version: string | undefined): string | undefined => {
  const match = /^v?(\d+)\.(\d+)/.exec((version ?? '').trim());
  return match ? `${Number(match[1])}.${Number(match[2])}` : undefined;
};

const atLeast = (version: string | undefined, floor: string): boolean => {
  const [major, minor] = (majorMinor(version) ?? '').split('.').map(Number);
  const [floorMajor, floorMinor] = floor.split('.').map(Number);
  return Number.isFinite(major) && Number.isFinite(minor) && (major > floorMajor || (major === floorMajor && minor >= floorMinor));
};

export interface PayloadContext {
  readonly version: string;
  readonly resource: string;
  readonly extra: ReadonlyArray<string>;
}

/** A well-formed payload context, or undefined. */
export const parsePayloadContext = (context: unknown): PayloadContext | undefined => {
  if (typeof context !== 'string') return undefined;
  const parts = context.split(':');
  if (parts.length < 6) return undefined;
  if (parts[0] !== 'urn' || parts[1] !== 'reso' || parts[2] !== 'metadata' || parts[4] !== 'resource') return undefined;
  if (!/^\d+\.\d+$/.test(parts[3])) return undefined;
  if (!RESOURCE_NAME.test(parts[5])) return undefined;
  const extra = parts.slice(6);
  if (extra[0] === 'field') return undefined;
  return { version: parts[3], resource: parts[5], extra };
};

export interface ContextCheck {
  /** The payload's `@reso.context`, undefined when absent. */
  readonly context: unknown;
  /** The resource the payload was requested or declared for, compared lowercase. */
  readonly resource?: string;
  /** The run's Data Dictionary version. */
  readonly version?: string;
  readonly acquisition: Acquisition;
  /** The payload is an item inside a page, whose context is the page's: an absent one is no finding. */
  readonly embedded?: boolean;
}

const finding = (severity: Violation['severity'], message: string, value?: unknown): Violation => ({
  field: CONTEXT_FIELD,
  severity,
  rule: 'context',
  message,
  ...(typeof value === 'string' ? { value } : {})
});

/** What is wrong with a payload's context. */
export const checkContext = (check: ContextCheck): ReadonlyArray<Violation> => {
  const strict = check.acquisition === 'rcf' || atLeast(check.version, CONTEXT_REQUIRED_FROM_DD_VERSION);
  const severity = strict ? 'error' : 'warning';
  if (check.context === undefined || check.context === null) {
    if (!strict || check.embedded === true) return [];
    return [finding('error', check.acquisition === 'rcf' ? CONTEXT_MESSAGES.required : CONTEXT_MESSAGES.requiredTransport)];
  }
  const parsed = parsePayloadContext(check.context);
  if (parsed === undefined) {
    return [finding(severity, `${CONTEXT_MESSAGES.malformed}; found ${JSON.stringify(check.context)}`, check.context)];
  }
  const runVersion = majorMinor(check.version);
  return [
    ...(check.version !== undefined && check.version !== '' && parsed.version !== runVersion
      ? [finding(severity, `${CONTEXT_MESSAGES.versionMismatch}: context "${parsed.version}", run "${check.version}"`, check.context)]
      : []),
    ...(check.resource !== undefined && check.resource !== '' && parsed.resource !== check.resource.toLowerCase()
      ? [
          finding(
            severity,
            `${CONTEXT_MESSAGES.resourceMismatch}: context "${parsed.resource}", requested "${check.resource}"`,
            check.context
          )
        ]
      : [])
  ];
};
