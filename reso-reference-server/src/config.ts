import { resolve } from 'node:path';
import type { EnumMode } from '@reso-standards/reso-common';
import { TARGET_RESOURCES } from './metadata/types.js';

/** Database backend type. */
export type DbBackend = 'postgres' | 'mongodb' | 'sqlite';

/** Enumeration mode (string enums with Lookup Resource, or OData EnumType definitions) — re-exported from the shared reso-common model. */
export type { EnumMode };

/** Server configuration derived from environment variables with sensible defaults. */
export interface ServerConfig {
  readonly port: number;
  readonly dbBackend: DbBackend;
  readonly enumMode: EnumMode;
  readonly entityEvent: boolean;
  readonly entityEventResourceRecordUrl: boolean;
  readonly compactionIntervalMs: number;
  readonly databaseUrl: string;
  readonly mongodbUrl: string;
  readonly sqliteDbPath: string;
  readonly metadataPath: string;
  /** Effective base URL for request-less consumers (OpenAPI `servers`, EntityEvent record URLs, logs). Equals
   *  {@link baseUrlOverride} when set, else `http://localhost:${port}`. NOT used for per-request OData response
   *  links — those derive the base from the request (see `resolveBaseUrl`). */
  readonly baseUrl: string;
  /** The EXPLICIT base-URL override only (BASE_URL env / programmatic), or undefined when unset. When unset,
   *  per-request response links are derived from the request's Host — so no static config is needed for
   *  local / Docker / direct-FQDN. Set it only to pin a canonical public URL the container can't observe. */
  readonly baseUrlOverride?: string;
  /** Root directory for resolving server assets (ui-config.json, field-groups.json, public/). */
  readonly serverRoot: string;
  /**
   * The resources served, by Data Dictionary resource name (`RESOURCES`, comma-separated). Defaults to
   * {@link TARGET_RESOURCES}. A listed resource with no fields in the metadata is skipped, as before, so a deployment
   * serving its own resources (`RESOURCES=OUID,System`) lists them here and defines them in its metadata file.
   */
  readonly resources: ReadonlyArray<string>;
  /** `READ_ONLY=true`: no create, update or delete route on any resource. */
  readonly readOnly: boolean;
  /**
   * `ENTITY_EVENT_SEQUENCE_START`: the least EntityEventSequence the server writes next, for a test deployment that
   * has to serve sequences above 2^53 (9007199254740992). Unset by default, and the sequence then starts at 1. The
   * sequence only moves forward: a value at or below the next sequence changes nothing. Needs `ENTITY_EVENT=true`.
   */
  readonly entityEventSequenceStart?: bigint;
  /**
   * `PRODUCTION_INSTANCE=true`: this server is a production instance serving real data, not the self-contained reference
   * server. Two things follow. It mounts only the OData service (the service document, `$metadata`, the resource routes)
   * and `/health`: no admin routes, mock OAuth endpoint, outbound proxy, Swagger UI, UI endpoints, metadata JSON API or
   * static files. And it leaves the database as it finds it: no table, index or collection setup and no Lookup seeding at
   * start, because a production database is set up and migrated separately, so the server can run with a login that
   * cannot write. Whether it accepts changes is `READ_ONLY`, a separate choice.
   */
  readonly productionInstance: boolean;
  /**
   * The service roots `/api/proxy` may forward to (`ALLOWED_SERVICE_ROOTS`, comma-separated), checked at start. An embedding
   * host can allow more while the server runs. With none, the proxy forwards nothing.
   */
  readonly allowedServiceRoots: ReadonlyArray<string>;
  /**
   * `ALLOW_ANY_SERVICE_ROOT=true`: the proxy forwards to any http(s) URL, as it did before allowed roots existed. For
   * compatibility only; it is logged as a warning at every start, and link-local and metadata addresses stay refused.
   */
  readonly allowAnyServiceRoot: boolean;
  /**
   * `ENTITY_EVENT_SUBSCRIPTIONS=true`: serve the `EventTypes` field of the EntityEvent Resource and the
   * EntityEventSubscription Resource (RCP-49). Needs `ENTITY_EVENT=true`.
   */
  readonly entityEventSubscriptions: boolean;
  /** Settings of push delivery for subscriptions. Read only when {@link entityEventSubscriptions} is on. */
  readonly subscriptions: SubscriptionSettings;
}

/** Push delivery settings for EntityEvent subscriptions (RCP-49). */
export interface SubscriptionSettings {
  /** `SUBSCRIPTION_QUEUE`: `local` (in memory, the default) or `sqs`. */
  readonly queue: 'local' | 'sqs';
  /** `SQS_ENDPOINT`: the endpoint of a local SQS-compatible container. With it set, no AWS configuration is read. */
  readonly sqsEndpoint?: string;
  /** `SQS_REGION`. */
  readonly sqsRegion: string;
  /** `SQS_QUEUE_URL`: the FIFO delivery queue. */
  readonly sqsQueueUrl?: string;
  /** `SQS_DEAD_LETTER_QUEUE_URL`: the FIFO queue that messages given up on are written to. */
  readonly sqsDeadLetterQueueUrl?: string;
  /** `SUBSCRIPTION_WORKER=false` leaves delivery to a caller that drives the worker itself, as tests do. */
  readonly runWorker: boolean;
  /** `SUBSCRIPTION_MAX_ATTEMPTS`: attempts before a message is given up on and its subscription stopped. */
  readonly maxAttempts: number;
  /** `SUBSCRIPTION_RETRY_BASE_SECONDS`: the delay before the second attempt; it doubles after that. */
  readonly retryBaseSeconds: number;
  /** `SUBSCRIPTION_RETRY_MAX_SECONDS`: the longest delay between attempts. */
  readonly retryMaxSeconds: number;
  /** `SUBSCRIPTION_REQUEST_TIMEOUT_MS`: how long an endpoint is given to answer. */
  readonly requestTimeoutMs: number;
  /** `SUBSCRIPTION_BATCH_SIZE`: events per message. */
  readonly batchSize: number;
  /** `SUBSCRIPTION_SECRET_OVERLAP_SECONDS`: how long deliveries carry both signatures after a secret is replaced. */
  readonly secretOverlapSeconds: number;
  /** `SUBSCRIPTION_POLL_SECONDS`: the long poll of the delivery loop. */
  readonly pollSeconds: number;
  /**
   * `SUBSCRIPTION_SECRET_KEY`: the key signing secrets are encrypted with before they are stored, as the base64
   * encoding of 32 bytes. Without it the server accepts no subscription with a CallbackUrl.
   */
  readonly secretKey?: string;
  /** `SUBSCRIPTION_SECRET_KEY_ID`: the id stored with each secret this key encrypts. Defaults to a digest of the key. */
  readonly secretKeyId?: string;
  /**
   * `SUBSCRIPTION_SECRET_PREVIOUS_KEYS`: a JSON object of keys that were current before, by id, each as base64 of 32
   * bytes. They open what they encrypted; nothing new is encrypted with them.
   */
  readonly previousSecretKeys: Readonly<Record<string, string>>;
  /**
   * `SUBSCRIPTION_DEVELOPMENT=true`: this is a development or test server. Only then may subscriptions run without
   * required authorization (every caller without a token is one shared client) and may test-only callback origins be
   * configured. Refused on a production instance.
   */
  readonly development: boolean;
  /**
   * `SUBSCRIPTION_TEST_CALLBACK_ORIGINS`, comma-separated. TEST ONLY, and only with `SUBSCRIPTION_DEVELOPMENT=true`:
   * loopback origins (for example `http://127.0.0.1:9000`) the server will deliver to although they are not `https`
   * and not globally reachable, so a test can run a receiver on this machine. An origin that is not a loopback
   * address is refused.
   */
  readonly testCallbackOrigins: ReadonlyArray<string>;
}

const commaList = (raw: string | undefined): ReadonlyArray<string> =>
  (raw ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(item => item.length > 0);

/** A JSON object of strings from a setting. Anything else is a mistake in the setting. */
const parseStringMap = (raw: string | undefined, name: string): Readonly<Record<string, string>> => {
  if (raw === undefined || raw.trim() === '') return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${name} must be a JSON object.`);
  const entries = Object.entries(parsed).flatMap(([key, value]) => (typeof value === 'string' ? [[key, value] as const] : []));
  if (entries.length !== Object.keys(parsed).length) throw new Error(`${name} must be a JSON object whose values are strings.`);
  return Object.fromEntries(entries);
};

/** Whether an origin is a loopback address literal: the only kind a test-only callback origin may be. */
const isLoopbackOrigin = (origin: string): boolean => {
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return url.origin === origin && (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === '::1');
};

/** The subscription settings from the environment. */
const loadSubscriptionSettings = (): SubscriptionSettings => {
  const queue = process.env.SUBSCRIPTION_QUEUE ?? 'local';
  if (queue !== 'local' && queue !== 'sqs') throw new Error(`Invalid SUBSCRIPTION_QUEUE: ${queue}. Must be "local" or "sqs".`);
  return {
    queue,
    ...(process.env.SQS_ENDPOINT !== undefined && { sqsEndpoint: process.env.SQS_ENDPOINT }),
    sqsRegion: process.env.SQS_REGION ?? 'us-east-1',
    ...(process.env.SQS_QUEUE_URL !== undefined && { sqsQueueUrl: process.env.SQS_QUEUE_URL }),
    ...(process.env.SQS_DEAD_LETTER_QUEUE_URL !== undefined && { sqsDeadLetterQueueUrl: process.env.SQS_DEAD_LETTER_QUEUE_URL }),
    runWorker: process.env.SUBSCRIPTION_WORKER !== 'false',
    maxAttempts: Number(process.env.SUBSCRIPTION_MAX_ATTEMPTS ?? 10),
    retryBaseSeconds: Number(process.env.SUBSCRIPTION_RETRY_BASE_SECONDS ?? 5),
    retryMaxSeconds: Number(process.env.SUBSCRIPTION_RETRY_MAX_SECONDS ?? 12 * 60 * 60),
    requestTimeoutMs: Number(process.env.SUBSCRIPTION_REQUEST_TIMEOUT_MS ?? 15000),
    batchSize: Number(process.env.SUBSCRIPTION_BATCH_SIZE ?? 25),
    secretOverlapSeconds: Number(process.env.SUBSCRIPTION_SECRET_OVERLAP_SECONDS ?? 24 * 60 * 60),
    pollSeconds: Number(process.env.SUBSCRIPTION_POLL_SECONDS ?? 2),
    ...(process.env.SUBSCRIPTION_SECRET_KEY !== undefined && { secretKey: process.env.SUBSCRIPTION_SECRET_KEY }),
    ...(process.env.SUBSCRIPTION_SECRET_KEY_ID !== undefined && { secretKeyId: process.env.SUBSCRIPTION_SECRET_KEY_ID }),
    previousSecretKeys: parseStringMap(process.env.SUBSCRIPTION_SECRET_PREVIOUS_KEYS, 'SUBSCRIPTION_SECRET_PREVIOUS_KEYS'),
    development: process.env.SUBSCRIPTION_DEVELOPMENT === 'true',
    testCallbackOrigins: commaList(process.env.SUBSCRIPTION_TEST_CALLBACK_ORIGINS)
  };
};

/** `RESOURCES` as a list. Unset means the default; set but naming nothing is a mistake, not "serve nothing". */
const parseResources = (raw: string | undefined): ReadonlyArray<string> | undefined => {
  if (raw === undefined) return undefined;
  const names = [
    ...new Set(
      raw
        .split(',')
        .map(name => name.trim())
        .filter(name => name.length > 0)
    )
  ];
  if (names.length === 0) throw new Error('RESOURCES is set but names no resources. Unset it to serve the default resources.');
  return names;
};

const INT64_MAX = 9223372036854775807n;

/** `ENTITY_EVENT_SEQUENCE_START` as an integer: a positive Edm.Int64, in digits. Unset means "leave the sequence alone". */
const parseSequenceStart = (raw: string | undefined): bigint | undefined => {
  if (raw === undefined || raw.trim() === '') return undefined;
  const start = /^\d+$/.test(raw.trim()) ? BigInt(raw.trim()) : undefined;
  if (start === undefined || start < 1n || start > INT64_MAX) {
    throw new Error(`Invalid ENTITY_EVENT_SEQUENCE_START: ${raw}. Must be an integer from 1 to ${INT64_MAX}.`);
  }
  return start;
};

/** Reads configuration from environment variables, with optional programmatic overrides. */
export const loadConfig = (overrides?: Partial<ServerConfig>): ServerConfig => {
  const port = overrides?.port ?? Number(process.env.PORT ?? 8080);
  const dbBackend = overrides?.dbBackend ?? ((process.env.DB_BACKEND ?? 'postgres') as DbBackend);
  const enumMode = overrides?.enumMode ?? ((process.env.ENUM_MODE ?? 'string') as EnumMode);
  const databaseUrl = overrides?.databaseUrl ?? process.env.DATABASE_URL ?? 'postgresql://reso:reso@localhost:5432/reso_reference';
  const mongodbUrl = overrides?.mongodbUrl ?? process.env.MONGODB_URL ?? 'mongodb://localhost:27017/reso_reference';
  const sqliteDbPath = overrides?.sqliteDbPath ?? process.env.SQLITE_DB_PATH ?? resolve(import.meta.dirname, '../reso_reference.db');
  const metadataPath = overrides?.metadataPath ?? process.env.METADATA_PATH ?? resolve(import.meta.dirname, '../server-metadata.json');
  // Explicit override only (undefined when neither is set) — when undefined, per-request OData links derive
  // their base from the request Host. `baseUrl` stays as the effective default for request-less consumers.
  const baseUrlOverride = overrides?.baseUrlOverride ?? overrides?.baseUrl ?? process.env.BASE_URL;
  const baseUrl = baseUrlOverride ?? `http://localhost:${port}`;
  const entityEvent = overrides?.entityEvent ?? process.env.ENTITY_EVENT === 'true';
  const entityEventResourceRecordUrl = overrides?.entityEventResourceRecordUrl ?? process.env.ENTITY_EVENT_RESOURCE_RECORD_URL === 'true';
  const compactionIntervalMs = overrides?.compactionIntervalMs ?? Number(process.env.COMPACTION_INTERVAL_MS ?? 3600000);
  // Default serverRoot: when running from dist/, resolve to src/ where asset files live
  const defaultRoot = import.meta.dirname.endsWith('/dist') ? resolve(import.meta.dirname, '../src') : import.meta.dirname;
  const serverRoot = overrides?.serverRoot ?? defaultRoot;
  const resources = overrides?.resources ?? parseResources(process.env.RESOURCES) ?? TARGET_RESOURCES;
  const readOnly = overrides?.readOnly ?? process.env.READ_ONLY === 'true';
  const entityEventSequenceStart = overrides?.entityEventSequenceStart ?? parseSequenceStart(process.env.ENTITY_EVENT_SEQUENCE_START);
  const productionInstance = overrides?.productionInstance ?? process.env.PRODUCTION_INSTANCE === 'true';
  const allowedServiceRoots =
    overrides?.allowedServiceRoots ??
    (process.env.ALLOWED_SERVICE_ROOTS ?? '')
      .split(',')
      .map(root => root.trim())
      .filter(root => root.length > 0);
  const allowAnyServiceRoot = overrides?.allowAnyServiceRoot ?? process.env.ALLOW_ANY_SERVICE_ROOT === 'true';
  const entityEventSubscriptions = overrides?.entityEventSubscriptions ?? process.env.ENTITY_EVENT_SUBSCRIPTIONS === 'true';
  const subscriptions = overrides?.subscriptions ?? loadSubscriptionSettings();

  if (dbBackend !== 'postgres' && dbBackend !== 'mongodb' && dbBackend !== 'sqlite') {
    throw new Error(`Invalid DB_BACKEND: ${dbBackend}. Must be "postgres", "mongodb", or "sqlite".`);
  }

  if (entityEventSubscriptions && !entityEvent) {
    throw new Error(
      'ENTITY_EVENT_SUBSCRIPTIONS=true needs ENTITY_EVENT=true: a subscription is a subscription to the EntityEvent Resource.'
    );
  }
  // Where the sequence starts is a testing aid: it has to be asked for, it means nothing without the EntityEvent
  // Resource, and a production instance, whose database is set up separately, refuses it.
  if (entityEventSequenceStart !== undefined && !entityEvent) {
    throw new Error('ENTITY_EVENT_SEQUENCE_START needs ENTITY_EVENT=true: it sets where EntityEventSequence starts.');
  }
  if (entityEventSequenceStart !== undefined && productionInstance) {
    throw new Error('ENTITY_EVENT_SEQUENCE_START is for development and tests and is refused on a production instance.');
  }
  // A subscription keeps its position as a JavaScript number, which is exact only up to 2^53 - 1.
  if (entityEventSequenceStart !== undefined && entityEventSubscriptions && entityEventSequenceStart > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(
      `ENTITY_EVENT_SEQUENCE_START above ${Number.MAX_SAFE_INTEGER} cannot be used with ENTITY_EVENT_SUBSCRIPTIONS=true: a subscription's position is exact only up to that value.`
    );
  }
  // The development setting and the test-only origins are default-deny: each has to be asked for, neither is
  // accepted on a production instance, and a test-only origin can only be a loopback address.
  if (entityEventSubscriptions && productionInstance && subscriptions.development) {
    throw new Error('SUBSCRIPTION_DEVELOPMENT is for development and tests and is refused on a production instance.');
  }
  if (entityEventSubscriptions && subscriptions.testCallbackOrigins.length > 0 && !subscriptions.development) {
    throw new Error('SUBSCRIPTION_TEST_CALLBACK_ORIGINS is for tests and needs SUBSCRIPTION_DEVELOPMENT=true.');
  }
  const notLoopback = subscriptions.testCallbackOrigins.find(origin => !isLoopbackOrigin(origin));
  if (entityEventSubscriptions && notLoopback !== undefined) {
    throw new Error(`SUBSCRIPTION_TEST_CALLBACK_ORIGINS accepts only loopback origins such as http://127.0.0.1:9000, not ${notLoopback}.`);
  }
  if (entityEventSubscriptions && subscriptions.queue === 'sqs' && (!subscriptions.sqsQueueUrl || !subscriptions.sqsDeadLetterQueueUrl)) {
    throw new Error('SUBSCRIPTION_QUEUE=sqs needs SQS_QUEUE_URL and SQS_DEAD_LETTER_QUEUE_URL.');
  }

  if (enumMode !== 'string' && enumMode !== 'enum-type') {
    throw new Error(`Invalid ENUM_MODE: ${enumMode}. Must be "string" or "enum-type".`);
  }

  return {
    port,
    dbBackend,
    enumMode,
    entityEvent,
    entityEventResourceRecordUrl,
    compactionIntervalMs,
    databaseUrl,
    mongodbUrl,
    sqliteDbPath,
    metadataPath,
    baseUrl,
    ...(baseUrlOverride !== undefined && { baseUrlOverride }),
    serverRoot,
    resources,
    readOnly,
    ...(entityEventSequenceStart !== undefined && { entityEventSequenceStart }),
    productionInstance,
    allowedServiceRoots,
    allowAnyServiceRoot,
    entityEventSubscriptions,
    subscriptions
  };
};
