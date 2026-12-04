/**
 * The HTTP routes of the EntityEventSubscription Resource (RCP-49, Sections 2.4 to 2.7): the Create, Update and
 * Delete actions of RCP-10, reads, and the `EntityEvents` navigation property a subscription's events are read
 * through. The rules are in `service.ts`; this file turns requests into calls and results into OData responses.
 */

import { createHash } from 'node:crypto';
import { type Request, type Response, Router } from 'express';
import type { AuthTokenConfig } from '../auth/config.js';
import { resolveRole } from '../auth/config.js';
import { requireAuth } from '../auth/middleware.js';
import { resolveBaseUrl } from '../odata/base-url.js';
import { buildODataError } from '../odata/errors.js';
import { setODataHeaders } from '../odata/headers.js';
import { ENTITY_EVENT, SUBSCRIPTION_EVENTS_NAVIGATION, SUBSCRIPTION_KEY, SUBSCRIPTION_RESOURCE } from './metadata.js';
import { type Caller, type Changed, type Refusal, type SubscriptionService, etagOf } from './service.js';
import type { Subscription } from './store.js';

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 2000;

/**
 * Who is asking: the bearer token presented, as a hash, so two clients never see each other's subscriptions and the
 * token itself is never stored. A request with no token is one shared anonymous client, which exists only on a
 * development server that requires no authorization. The admin token administers every subscription.
 */
const callerOf = (req: Request, auth: AuthTokenConfig): Caller => {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
  if (token === undefined) return { id: 'anonymous', admin: false };
  return { id: createHash('sha256').update(token).digest('hex'), admin: resolveRole(token, auth) === 'admin' };
};

/** The representation of a subscription: the fields of Section 2.4. `SigningSecret` is null unless just issued. */
export const representation = (subscription: Subscription, issuedSecret?: string): Record<string, unknown> => ({
  [SUBSCRIPTION_KEY]: subscription.key,
  EntityEventFilter: subscription.filter,
  EntityEventSequence: subscription.sequence,
  CallbackUrl: subscription.callbackUrl,
  EntityEventSource: subscription.source,
  ActiveYN: subscription.active,
  SigningSecret: issuedSecret ?? null,
  ModificationTimestamp: subscription.modified
});

/** The OData annotations of a subscription. The ETag is the subscription's own, the same in every response for one state. */
const annotations = (baseUrl: string, subscription: Subscription): Record<string, string> => ({
  '@odata.context': `${baseUrl}/$metadata#${SUBSCRIPTION_RESOURCE}/$entity`,
  '@odata.id': `${baseUrl}/${SUBSCRIPTION_RESOURCE}('${subscription.key}')`,
  '@odata.editLink': `${baseUrl}/${SUBSCRIPTION_RESOURCE}('${subscription.key}')`,
  '@odata.etag': etagOf(subscription)
});

const ERROR_CODES: Readonly<Record<Refusal['status'], string>> = { 400: '20100', 404: '40400', 409: '40900', 412: '41200' };

const sendRefusal = (res: Response, refusal: Refusal, operation: string): void => {
  setODataHeaders(res);
  res
    .status(refusal.status)
    .json(buildODataError(ERROR_CODES[refusal.status], refusal.message, [{ target: refusal.target, message: refusal.message }], operation));
};

const sendFailure = (res: Response, err: unknown, operation: string): void => {
  setODataHeaders(res);
  res.status(500).json(buildODataError('50000', err instanceof Error ? err.message : 'Internal server error', [], operation));
};

const headerText = (value: string | ReadonlyArray<string> | undefined): string | undefined =>
  typeof value === 'string' ? value : value?.join(', ');

const prefersMinimal = (req: Request): boolean => headerText(req.headers.prefer)?.includes('return=minimal') ?? false;

const nonNegativeInteger = (value: unknown): number | undefined =>
  typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : undefined;

export const createSubscriptionRouter = (
  service: SubscriptionService,
  auth: AuthTokenConfig,
  baseUrlOverride: string | undefined
): Router => {
  const router = Router();
  const keyPattern = new RegExp(`^/${SUBSCRIPTION_RESOURCE}\\('([^']+)'\\)$`);
  const eventsPattern = new RegExp(`^/${SUBSCRIPTION_RESOURCE}\\('([^']+)'\\)/${SUBSCRIPTION_EVENTS_NAVIGATION}$`);
  const read = requireAuth('read', auth);
  const write = requireAuth('write', auth);
  const keyOf = (req: Request): string => decodeURIComponent(String(req.params['0']));
  const ifMatchOf = (req: Request): string | undefined => headerText(req.headers['if-match']);

  /**
   * Answers a create or an update. The representation is returned whenever a secret was issued, whatever the Prefer
   * header asks for: a minimal response has no body to carry the secret (Section 2.5).
   */
  const sendChanged = (req: Request, res: Response, changed: Changed, created: boolean): void => {
    const { subscription, issuedSecret } = changed;
    const baseUrl = resolveBaseUrl(req, baseUrlOverride);
    const locationUrl = `${baseUrl}/${SUBSCRIPTION_RESOURCE}('${subscription.key}')`;
    res.set('ETag', etagOf(subscription));
    if (prefersMinimal(req) && issuedSecret === undefined) {
      setODataHeaders(res, { entityId: subscription.key, locationUrl, preferenceApplied: 'return=minimal' });
      res.status(204).send();
      return;
    }
    setODataHeaders(res, { entityId: subscription.key, locationUrl, preferenceApplied: 'return=representation' });
    res.status(created ? 201 : 200).json({ ...annotations(baseUrl, subscription), ...representation(subscription, issuedSecret) });
  };

  router.post(`/${SUBSCRIPTION_RESOURCE}`, write, async (req, res) => {
    try {
      const outcome = await service.create(callerOf(req, auth), req.body);
      if (!outcome.ok) return sendRefusal(res, outcome, 'Create');
      sendChanged(req, res, outcome.value, true);
    } catch (err) {
      sendFailure(res, err, 'Create');
    }
  });

  router.get(`/${SUBSCRIPTION_RESOURCE}`, read, async (req, res) => {
    try {
      const subscriptions = await service.list(callerOf(req, auth));
      setODataHeaders(res);
      res.status(200).json({
        '@odata.context': `${resolveBaseUrl(req, baseUrlOverride)}/$metadata#${SUBSCRIPTION_RESOURCE}`,
        value: subscriptions.map(subscription => ({ '@odata.etag': etagOf(subscription), ...representation(subscription) }))
      });
    } catch (err) {
      sendFailure(res, err, 'Query');
    }
  });

  router.get(keyPattern, read, async (req, res) => {
    try {
      const outcome = await service.read(callerOf(req, auth), keyOf(req));
      if (!outcome.ok) return sendRefusal(res, outcome, 'Read');
      setODataHeaders(res);
      res.set('ETag', etagOf(outcome.value));
      res.status(200).json({ ...annotations(resolveBaseUrl(req, baseUrlOverride), outcome.value), ...representation(outcome.value) });
    } catch (err) {
      sendFailure(res, err, 'Read');
    }
  });

  // An update or a delete with If-Match is made only to the version the ETag names: otherwise 412 (OData 8.2.4).
  router.patch(keyPattern, write, async (req, res) => {
    try {
      const outcome = await service.update(callerOf(req, auth), keyOf(req), req.body, ifMatchOf(req));
      if (!outcome.ok) return sendRefusal(res, outcome, 'Update');
      sendChanged(req, res, outcome.value, false);
    } catch (err) {
      sendFailure(res, err, 'Update');
    }
  });

  router.delete(keyPattern, write, async (req, res) => {
    try {
      const outcome = await service.remove(callerOf(req, auth), keyOf(req), ifMatchOf(req));
      if (!outcome.ok) return sendRefusal(res, outcome, 'Delete');
      setODataHeaders(res);
      res.status(204).send();
    } catch (err) {
      sendFailure(res, err, 'Delete');
    }
  });

  // GET /EntityEventSubscription('key')/EntityEvents: the subscription's events, in the EntityEvent shape (Section 2.7).
  router.get(eventsPattern, read, async (req, res) => {
    try {
      const clientTop = nonNegativeInteger(req.query.$top);
      const skip = nonNegativeInteger(req.query.$skip) ?? 0;
      const pageSize = Math.min(clientTop ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
      const key = keyOf(req);
      const outcome = await service.pull(callerOf(req, auth), key, pageSize, skip);
      if (!outcome.ok) return sendRefusal(res, outcome, 'Read');

      const baseUrl = resolveBaseUrl(req, baseUrlOverride);
      const value = outcome.value;
      // Paged as the EntityEvent Resource is: a full page that the client's $top did not ask for carries a nextLink.
      const partial = value.length === pageSize && pageSize > 0 && clientTop === undefined;
      setODataHeaders(res);
      res.status(200).json({
        '@odata.context': `${baseUrl}/$metadata#${ENTITY_EVENT}`,
        value,
        ...(partial && {
          '@odata.nextLink': `${baseUrl}/${SUBSCRIPTION_RESOURCE}('${encodeURIComponent(key)}')/${SUBSCRIPTION_EVENTS_NAVIGATION}?$skip=${skip + pageSize}`
        })
      });
    } catch (err) {
      sendFailure(res, err, 'Read');
    }
  });

  return router;
};
