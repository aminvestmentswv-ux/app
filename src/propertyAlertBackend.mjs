/**
 * Consent and delivery planning for AM Investments property email/SMS alerts.
 *
 * This module performs no network I/O and never sends messages. The deployment
 * adapter must keep delivery disabled until private storage, provider
 * credentials, opt-out webhooks, and a targeted test have all been verified.
 */

export const ALERTABLE_STATUSES = Object.freeze(['available', 'coming-soon']);
export const CHANNELS = Object.freeze(['email', 'sms']);
export const SCOPES = Object.freeze(['all', 'property']);
export const STOP_KEYWORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);

function requireString(value, name, max = 512) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new TypeError(`${name} must be a non-empty string of at most ${max} characters`);
  }
  return value.trim();
}

export function normalizeEmail(value) {
  const email = requireString(value, 'email', 320).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new TypeError('email is invalid');
  }
  return email;
}

export function normalizeUsPhone(value) {
  let digits = requireString(value, 'phone', 32).replace(/\D/g, '');
  if (digits.length === 10) digits = '1' + digits;
  if (digits.length !== 11 || !digits.startsWith('1')) {
    throw new TypeError('phone must be a US number');
  }
  return '+' + digits;
}

export function normalizeDestination(channel, value) {
  if (!CHANNELS.includes(channel)) throw new TypeError('unsupported channel');
  return channel === 'email' ? normalizeEmail(value) : normalizeUsPhone(value);
}

export function validateSubscriptionRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('subscription request must be an object');
  }
  const channel = requireString(input.channel, 'channel', 16).toLowerCase();
  const scope = requireString(input.scope, 'scope', 16).toLowerCase();
  if (!CHANNELS.includes(channel)) throw new TypeError('unsupported channel');
  if (!SCOPES.includes(scope)) throw new TypeError('unsupported scope');
  if (input.consent !== true) throw new TypeError('explicit consent is required');

  const consentVersion = requireString(input.consentVersion, 'consentVersion', 80);
  const consentText = requireString(input.consentText, 'consentText', 2000);
  const destination = normalizeDestination(channel, input.destination);
  const propertyId = scope === 'property'
    ? requireString(input.propertyId, 'propertyId', 160)
    : null;
  if (scope === 'all' && input.propertyId != null) {
    throw new TypeError('all-listing scope must not include propertyId');
  }

  const requestedStatuses = input.statuses ?? ALERTABLE_STATUSES;
  if (!Array.isArray(requestedStatuses) || requestedStatuses.length === 0) {
    throw new TypeError('statuses must be a non-empty array');
  }
  const statuses = [...new Set(requestedStatuses.map(status =>
    requireString(status, 'status', 32).toLowerCase()
  ))].sort();
  if (statuses.some(status => !ALERTABLE_STATUSES.includes(status))) {
    throw new TypeError('unsupported listing status');
  }

  return Object.freeze({
    channel,
    scope,
    propertyId,
    statuses,
    destination,
    consentVersion,
    consentText,
  });
}

export function createPendingSubscription(validated, {
  id,
  destinationHash,
  destinationCiphertext,
  verificationTokenHash,
  verificationTokenCiphertext,
  managementTokenHash,
  managementTokenCiphertext,
  consentedAt,
  source = 'buyer-site',
  sourceIpHash = null,
  userAgentHash = null,
} = {}) {
  if (!validated || !CHANNELS.includes(validated.channel)) {
    throw new TypeError('validated subscription is required');
  }
  return Object.freeze({
    id: requireString(id, 'id', 160),
    channel: validated.channel,
    scope: validated.scope,
    propertyId: validated.propertyId,
    statuses: [...validated.statuses],
    destinationHash: requireString(destinationHash, 'destinationHash', 256),
    destinationCiphertext: requireString(destinationCiphertext, 'destinationCiphertext', 8192),
    verificationTokenHash: requireString(verificationTokenHash, 'verificationTokenHash', 256),
    verificationTokenCiphertext: requireString(verificationTokenCiphertext, 'verificationTokenCiphertext', 8192),
    managementTokenHash: requireString(managementTokenHash, 'managementTokenHash', 256),
    managementTokenCiphertext: requireString(managementTokenCiphertext, 'managementTokenCiphertext', 8192),
    consentVersion: validated.consentVersion,
    consentText: validated.consentText,
    consentedAt: requireString(consentedAt, 'consentedAt', 80),
    verifiedAt: null,
    unsubscribedAt: null,
    status: 'pending',
    source: requireString(source, 'source', 80),
    sourceIpHash,
    userAgentHash,
  });
}

export function confirmSubscription(subscription, verifiedAt) {
  if (!subscription || subscription.status !== 'pending') {
    throw new TypeError('only pending subscriptions can be confirmed');
  }
  return Object.freeze({
    ...subscription,
    status: 'active',
    verifiedAt: requireString(verifiedAt, 'verifiedAt', 80),
    verificationTokenHash: null,
  });
}

export function unsubscribeSubscription(subscription, {
  unsubscribedAt,
  reason,
  source,
} = {}) {
  if (!subscription || !['pending', 'active', 'unsubscribed'].includes(subscription.status)) {
    throw new TypeError('subscription is invalid');
  }
  if (subscription.status === 'unsubscribed') return subscription;
  return Object.freeze({
    ...subscription,
    status: 'unsubscribed',
    unsubscribedAt: requireString(unsubscribedAt, 'unsubscribedAt', 80),
    unsubscribeReason: requireString(reason, 'reason', 120),
    unsubscribeSource: requireString(source, 'source', 80),
    verificationTokenHash: null,
  });
}

export function applySmsKeyword(subscription, text, receivedAt) {
  const keyword = requireString(text, 'message', 80).toUpperCase().replace(/[^A-Z]/g, '');
  if (STOP_KEYWORDS.has(keyword)) {
    return {
      action: 'unsubscribe',
      subscription: unsubscribeSubscription(subscription, {
        unsubscribedAt: receivedAt,
        reason: 'sms-stop-keyword',
        source: 'sms-provider-webhook',
      }),
    };
  }
  if (keyword === 'HELP') return {action: 'help', subscription};
  // START never silently recreates consent. A new explicit subscription flow is required.
  if (keyword === 'START' || keyword === 'UNSTOP') return {action: 'fresh-consent-required', subscription};
  return {action: 'ignore', subscription};
}

function inventoryMap(properties) {
  if (!Array.isArray(properties)) throw new TypeError('properties must be an array');
  const result = new Map();
  for (const property of properties) {
    const id = requireString(property?.id, 'property.id', 160);
    const status = requireString(property?.status, 'property.status', 32).toLowerCase();
    if (result.has(id)) throw new TypeError('duplicate property id');
    result.set(id, {id, status, address: requireString(property.address, 'property.address', 500)});
  }
  return result;
}

export function deriveVerifiedListingEvents({
  previousProperties,
  currentProperties,
  publicationVerified,
  publicationId,
  occurredAt,
}) {
  if (publicationVerified !== true) {
    throw new TypeError('verified publication is required');
  }
  const release = requireString(publicationId, 'publicationId', 160);
  const timestamp = requireString(occurredAt, 'occurredAt', 80);
  const previous = inventoryMap(previousProperties);
  const current = inventoryMap(currentProperties);
  const events = [];

  for (const property of current.values()) {
    if (!ALERTABLE_STATUSES.includes(property.status)) continue;
    const fromStatus = previous.get(property.id)?.status ?? null;
    if (fromStatus === property.status) continue;
    events.push(Object.freeze({
      id: `${release}:${property.id}:${fromStatus ?? 'new'}>${property.status}`,
      publicationId: release,
      propertyId: property.id,
      address: property.address,
      fromStatus,
      toStatus: property.status,
      occurredAt: timestamp,
    }));
  }
  return events;
}

export function subscriptionMatchesEvent(subscription, event) {
  if (!subscription || subscription.status !== 'active' || !subscription.verifiedAt ||
      subscription.unsubscribedAt || !CHANNELS.includes(subscription.channel)) {
    return false;
  }
  if (!ALERTABLE_STATUSES.includes(event?.toStatus) ||
      !subscription.statuses.includes(event.toStatus)) {
    return false;
  }
  return subscription.scope === 'all' ||
    (subscription.scope === 'property' && subscription.propertyId === event.propertyId);
}

export function deliveryKey(subscription, event) {
  return `property-alert:v1:${event.id}:${subscription.id}:${subscription.channel}`;
}

export function planOutboxDeliveries(subscriptions, events) {
  if (!Array.isArray(subscriptions) || !Array.isArray(events)) {
    throw new TypeError('subscriptions and events must be arrays');
  }
  const byKey = new Map();
  for (const event of events) {
    for (const subscription of subscriptions) {
      if (!subscriptionMatchesEvent(subscription, event)) continue;
      const key = deliveryKey(subscription, event);
      byKey.set(key, Object.freeze({
        key,
        subscriptionId: subscription.id,
        eventId: event.id,
        channel: subscription.channel,
        destinationCiphertext: subscription.destinationCiphertext,
        propertyId: event.propertyId,
        status: event.toStatus,
        address: event.address,
        state: 'queued',
      }));
    }
  }
  return [...byKey.values()];
}

export function assertDeliveryGate({
  mode,
  baselineVerified,
  storageVerified,
  optOutWebhookVerified,
  providerVerified,
  targetedTestAuthorized,
}) {
  if (mode !== 'production') throw new Error('delivery is disabled');
  if (![baselineVerified, storageVerified, optOutWebhookVerified, providerVerified,
        targetedTestAuthorized].every(value => value === true)) {
    throw new Error('delivery verification gates are incomplete');
  }
  return true;
}
