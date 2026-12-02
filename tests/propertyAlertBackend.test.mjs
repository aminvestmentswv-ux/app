import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applySmsKeyword,
  assertDeliveryGate,
  confirmSubscription,
  createPendingSubscription,
  deliveryKey,
  deriveVerifiedListingEvents,
  normalizeUsPhone,
  planOutboxDeliveries,
  subscriptionMatchesEvent,
  unsubscribeSubscription,
  validateSubscriptionRequest,
} from '../src/propertyAlertBackend.mjs';

const now = '2026-11-30T12:00:00Z';

function pending(overrides = {}) {
  const request = validateSubscriptionRequest({
    channel: 'email',
    destination: 'Buyer@Example.com',
    scope: 'all',
    statuses: ['available', 'coming-soon'],
    consent: true,
    consentVersion: 'buyer-alerts-2026-11',
    consentText: 'Send requested AM Investments property alerts. Unsubscribe any time.',
    ...overrides,
  });
  return createPendingSubscription(request, {
    id: overrides.id ?? 'sub-1',
    destinationHash: 'sha256:destination',
    destinationCiphertext: 'encrypted:destination',
    verificationTokenHash: 'sha256:verify',
    verificationTokenCiphertext: 'encrypted:verify',
    managementTokenHash: 'sha256:manage',
    managementTokenCiphertext: 'encrypted:manage',
    consentedAt: now,
    source: 'buyer-site',
  });
}

test('requires explicit consent and a versioned disclosure', () => {
  assert.throws(() => validateSubscriptionRequest({
    channel: 'email',
    destination: 'buyer@example.com',
    scope: 'all',
    statuses: ['available'],
    consent: false,
    consentVersion: 'v1',
    consentText: 'disclosure',
  }), /explicit consent/);
  assert.throws(() => validateSubscriptionRequest({
    channel: 'email',
    destination: 'buyer@example.com',
    scope: 'all',
    statuses: ['available'],
    consent: true,
    consentVersion: '',
    consentText: 'disclosure',
  }), /consentVersion/);
});

test('normalizes destinations and rejects mixed scope', () => {
  assert.equal(normalizeUsPhone('(304) 555-0100'), '+13045550100');
  assert.equal(validateSubscriptionRequest({
    channel: 'email',
    destination: ' Buyer@Example.com ',
    scope: 'all',
    statuses: ['coming-soon', 'available', 'available'],
    consent: true,
    consentVersion: 'v1',
    consentText: 'disclosure',
  }).destination, 'buyer@example.com');
  assert.throws(() => validateSubscriptionRequest({
    channel: 'sms',
    destination: '3045550100',
    scope: 'all',
    propertyId: 'bluebell',
    consent: true,
    consentVersion: 'v1',
    consentText: 'disclosure',
  }), /must not include propertyId/);
});

test('per-property subscriptions require an exact property id', () => {
  assert.throws(() => pending({scope: 'property', propertyId: ''}), /propertyId/);
  const item = pending({
    id: 'sub-bluebell',
    scope: 'property',
    propertyId: '5115-bluebell-drive',
  });
  assert.equal(item.scope, 'property');
  assert.equal(item.propertyId, '5115-bluebell-drive');
});

test('pending subscriptions cannot receive alerts until confirmed', () => {
  const item = pending();
  const event = {propertyId: 'p1', toStatus: 'available'};
  assert.equal(subscriptionMatchesEvent(item, event), false);
  const active = confirmSubscription(item, '2026-11-30T12:05:00Z');
  assert.equal(active.status, 'active');
  assert.equal(subscriptionMatchesEvent(active, event), true);
});

test('verified publications produce only new or transitioned alertable statuses', () => {
  const previousProperties = [
    {id: 'same', status: 'available', address: '1 Same St'},
    {id: 'sold-to-available', status: 'sold', address: '2 Return St'},
    {id: 'available-to-sold', status: 'available', address: '3 Sold St'},
    {id: 'coming-to-available', status: 'coming-soon', address: '4 Ready St'},
  ];
  const currentProperties = [
    {id: 'same', status: 'available', address: '1 Same St'},
    {id: 'sold-to-available', status: 'available', address: '2 Return St'},
    {id: 'available-to-sold', status: 'sold', address: '3 Sold St'},
    {id: 'coming-to-available', status: 'available', address: '4 Ready St'},
    {id: 'new-coming', status: 'coming-soon', address: '5 New St'},
  ];
  const events = deriveVerifiedListingEvents({
    previousProperties,
    currentProperties,
    publicationVerified: true,
    publicationId: 'commit-abc123',
    occurredAt: now,
  });
  assert.deepEqual(events.map(event => event.propertyId).sort(),
    ['coming-to-available', 'new-coming', 'sold-to-available']);
  assert.equal(events.find(event => event.propertyId === 'coming-to-available').fromStatus,
    'coming-soon');
  assert.throws(() => deriveVerifiedListingEvents({
    previousProperties,
    currentProperties,
    publicationVerified: false,
    publicationId: 'commit-abc123',
    occurredAt: now,
  }), /verified publication/);
});

test('all-listing and named-property scopes match only requested statuses', () => {
  const all = confirmSubscription(pending({id: 'all'}), now);
  const named = confirmSubscription(pending({
    id: 'named',
    scope: 'property',
    propertyId: 'bluebell',
    statuses: ['coming-soon'],
  }), now);
  const bluebellComing = {propertyId: 'bluebell', toStatus: 'coming-soon'};
  const otherComing = {propertyId: 'other', toStatus: 'coming-soon'};
  const bluebellAvailable = {propertyId: 'bluebell', toStatus: 'available'};
  assert.equal(subscriptionMatchesEvent(all, otherComing), true);
  assert.equal(subscriptionMatchesEvent(named, bluebellComing), true);
  assert.equal(subscriptionMatchesEvent(named, otherComing), false);
  assert.equal(subscriptionMatchesEvent(named, bluebellAvailable), false);
});

test('unsubscribes are immediate, idempotent, and cancel future matching', () => {
  const active = confirmSubscription(pending(), now);
  const stopped = unsubscribeSubscription(active, {
    unsubscribedAt: '2026-11-30T12:10:00Z',
    reason: 'management-link',
    source: 'email-unsubscribe',
  });
  assert.equal(stopped.status, 'unsubscribed');
  assert.equal(subscriptionMatchesEvent(stopped, {propertyId: 'p1', toStatus: 'available'}), false);
  assert.equal(unsubscribeSubscription(stopped, {
    unsubscribedAt: 'later',
    reason: 'again',
    source: 'again',
  }), stopped);
});

test('SMS STOP variants unsubscribe and START requires fresh consent', () => {
  const active = confirmSubscription(pending({
    channel: 'sms',
    destination: '304-555-0100',
  }), now);
  for (const word of ['STOP', 'stop all', 'Unsubscribe', 'CANCEL', 'END', 'QUIT']) {
    const result = applySmsKeyword(active, word, '2026-11-30T12:11:00Z');
    assert.equal(result.action, 'unsubscribe');
    assert.equal(result.subscription.status, 'unsubscribed');
  }
  assert.equal(applySmsKeyword(active, 'HELP', now).action, 'help');
  assert.equal(applySmsKeyword(active, 'START', now).action, 'fresh-consent-required');
  assert.equal(applySmsKeyword(active, 'hello', now).action, 'ignore');
});

test('outbox planning is deterministic and deduplicates by idempotency key', () => {
  const all = confirmSubscription(pending({id: 'sub-a'}), now);
  const named = confirmSubscription(pending({
    id: 'sub-b',
    channel: 'sms',
    destination: '3045550100',
    scope: 'property',
    propertyId: 'bluebell',
  }), now);
  const event = {
    id: 'commit:bluebell:new>available',
    propertyId: 'bluebell',
    toStatus: 'available',
    address: '5115 Bluebell Drive',
  };
  const planned = planOutboxDeliveries([all, named, all], [event, event]);
  assert.equal(planned.length, 2);
  assert.deepEqual(planned.map(row => row.key).sort(), [
    deliveryKey(all, event),
    deliveryKey(named, event),
  ].sort());
});

test('delivery gate fails closed until every production verification is true', () => {
  const complete = {
    mode: 'production',
    baselineVerified: true,
    storageVerified: true,
    optOutWebhookVerified: true,
    providerVerified: true,
    targetedTestAuthorized: true,
  };
  assert.equal(assertDeliveryGate(complete), true);
  assert.throws(() => assertDeliveryGate({...complete, mode: 'dry-run'}), /disabled/);
  for (const key of ['baselineVerified', 'storageVerified', 'optOutWebhookVerified',
    'providerVerified', 'targetedTestAuthorized']) {
    assert.throws(() => assertDeliveryGate({...complete, [key]: false}), /incomplete/);
  }
});
