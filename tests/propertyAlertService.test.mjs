import assert from 'node:assert/strict';
import test from 'node:test';

import {createPropertyAlertService} from '../src/propertyAlertService.mjs';

function memoryStore() {
  const state = {
    subscriptions: new Map(),
    consent: [],
    verification: [],
    providerEvents: new Set(),
    deliveries: [],
    cancelled: [],
    uncertain: [],
    verificationUncertain: [],
    publications: [],
  };
  const transaction = async callback => callback({
    replacePendingSubscription: async item => { state.subscriptions.set(item.id, item); return item; },
    updateSubscription: async item => state.subscriptions.set(item.id, item),
    appendConsentEvent: async item => state.consent.push(item),
    enqueueVerification: async item => state.verification.push(item),
    cancelQueuedDeliveries: async id => state.cancelled.push(id),
    cancelVerificationMessages: async id => {
      state.verification = state.verification.filter(item => item.subscriptionId !== id);
    },
  });
  return {
    state,
    ready: async () => true,
    deliveryEnabled: async () => true,
    transaction,
    isVerifiedProperty: async id => id === 'bluebell',
    findByVerificationTokenHash: async hash =>
      [...state.subscriptions.values()].find(item => item.verificationTokenHash === hash),
    findByManagementTokenHash: async hash =>
      [...state.subscriptions.values()].find(item => item.managementTokenHash === hash),
    recordProviderEventOnce: async event => {
      if (state.providerEvents.has(event.eventId)) return false;
      state.providerEvents.add(event.eventId);
      return true;
    },
    findActiveByDestinationHash: async (channel, hash) =>
      [...state.subscriptions.values()].filter(item =>
        item.status === 'active' && item.channel === channel && item.destinationHash === hash),
    findSubscriptionById: async id => state.subscriptions.get(id),
    listActiveSubscriptions: async () =>
      [...state.subscriptions.values()].filter(item => item.status === 'active'),
    hasPublicationBaseline: async () => state.publications.length > 0,
    saveVerifiedPublication: async value => { state.publications.push(value); return value; },
    latestVerifiedProperties: async () => state.publications.at(-1)?.currentProperties ?? null,
    claimDeliveries: async () => state.deliveries,
    cancelDelivery: async key => state.cancelled.push(key),
    markDeliverySent: async () => {},
    markDeliveryFailed: async () => {},
    markDeliveryUncertain: async key => state.uncertain.push(key),
    claimVerifications: async () => state.verification,
    markVerificationSent: async () => {},
    markVerificationFailed: async () => {},
    markVerificationUncertain: async key => state.verificationUncertain.push(key),
  };
}

function fakeCryptography() {
  let counter = 0;
  return {
    randomId: () => `sub-${++counter}`,
    randomToken: () => `token-${++counter}-${'x'.repeat(40)}`,
    hash: async value => `hash:${value}`,
    encrypt: async value => `enc:${value}`,
    decrypt: async value => value.slice(4),
  };
}

const request = {
  channel: 'sms',
  destination: '(304) 555-0100',
  scope: 'property',
  propertyId: 'bluebell',
  statuses: ['coming-soon'],
  consent: true,
  consentVersion: 'buyer-alerts-2026-11',
  consentText: 'Send text alerts for this property. Reply STOP to unsubscribe.',
};

test('request creates pending encrypted record, consent evidence, and verification outbox', async () => {
  const store = memoryStore();
  const service = createPropertyAlertService({
    store,
    cryptography: fakeCryptography(),
    providers: {},
    clock: () => new Date('2026-11-30T12:00:00Z'),
  });
  assert.deepEqual(await service.requestSubscription(request, {
    sourceIp: '203.0.113.1',
    userAgent: 'test',
  }), {status: 'pending-verification'});
  const [subscription] = store.state.subscriptions.values();
  assert.equal(subscription.status, 'pending');
  assert.equal(subscription.destinationCiphertext, 'enc:+13045550100');
  assert.equal(subscription.destinationHash, 'hash:+13045550100');
  assert.equal(subscription.sourceIpHash, 'hash:203.0.113.1');
  assert.equal(store.state.consent[0].action, 'requested');
  assert.equal(store.state.verification.length, 1);
  assert.doesNotMatch(JSON.stringify(store.state), /203\.0\.113\.1(?!")/);
});

test('unknown named property is rejected before subscriber state is written', async () => {
  const store = memoryStore();
  const service = createPropertyAlertService({
    store,
    cryptography: fakeCryptography(),
    providers: {},
  });
  await assert.rejects(service.requestSubscription({...request, propertyId: 'unknown'}),
    /verified inventory/);
  assert.equal(store.state.subscriptions.size, 0);
});

test('verification activates once and expired verification fails closed', async () => {
  const store = memoryStore();
  let clock = new Date('2026-11-30T12:00:00Z');
  const service = createPropertyAlertService({
    store,
    cryptography: fakeCryptography(),
    providers: {},
    clock: () => clock,
    verificationTtlMs: 60_000,
  });
  await service.requestSubscription(request);
  const [subscription] = store.state.subscriptions.values();
  const raw = await fakeCryptography().decrypt(subscription.verificationTokenCiphertext);
  assert.equal(await service.confirmVerification(raw), true);
  assert.equal(store.state.subscriptions.get(subscription.id).status, 'active');
  assert.equal(await service.confirmVerification(raw), false);

  await service.requestSubscription({...request, destination: '3045550101'});
  const second = [...store.state.subscriptions.values()].find(item => item.id !== subscription.id);
  const secondRaw = await fakeCryptography().decrypt(second.verificationTokenCiphertext);
  clock = new Date('2026-11-30T12:02:00Z');
  assert.equal(await service.confirmVerification(secondRaw), false);
  assert.equal(store.state.subscriptions.get(second.id).status, 'unsubscribed');
});

test('management link and signed-provider STOP paths cancel queued delivery immediately', async () => {
  const store = memoryStore();
  const crypto = fakeCryptography();
  const service = createPropertyAlertService({
    store,
    cryptography: crypto,
    providers: {},
    clock: () => new Date('2026-11-30T12:00:00Z'),
  });
  await service.requestSubscription(request);
  let [subscription] = store.state.subscriptions.values();
  const verify = await crypto.decrypt(subscription.verificationTokenCiphertext);
  await service.confirmVerification(verify);
  subscription = store.state.subscriptions.get(subscription.id);

  assert.deepEqual(await service.receiveSms({
    eventId: 'sms-event-1',
    from: '+13045550100',
    text: 'STOP',
  }), {status: 'processed', subscriptionsChanged: 1});
  assert.equal(store.state.subscriptions.get(subscription.id).status, 'unsubscribed');
  assert.deepEqual(await service.receiveSms({
    eventId: 'sms-event-1',
    from: '+13045550100',
    text: 'STOP',
  }), {status: 'duplicate'});
  assert.ok(store.state.cancelled.includes(subscription.id));

  await service.requestSubscription({...request, channel: 'email',
    destination: 'buyer@example.com', scope: 'all', propertyId: undefined});
  const email = [...store.state.subscriptions.values()].find(item => item.channel === 'email');
  const management = await crypto.decrypt(email.managementTokenCiphertext);
  assert.equal(await service.unsubscribeByManagementToken(management), true);
  assert.equal(store.state.subscriptions.get(email.id).status, 'unsubscribed');
});

test('delivery cannot call providers unless every production gate is verified', async () => {
  let sent = 0;
  const store = memoryStore();
  const service = createPropertyAlertService({
    store,
    cryptography: fakeCryptography(),
    providers: {email: {send: async () => { sent += 1; return {messageId: 'm1'}; }}},
    deliveryGates: {
      mode: 'disabled',
      baselineVerified: true,
      storageVerified: true,
      optOutWebhookVerified: true,
      providerVerified: true,
      targetedTestAuthorized: true,
    },
  });
  await assert.rejects(service.deliverDue(), /disabled/);
  assert.equal(sent, 0);
});


test('initial verified inventory establishes a no-send baseline exactly once', async () => {
  const store = memoryStore();
  const service = createPropertyAlertService({
    store,
    cryptography: fakeCryptography(),
    providers: {},
  });
  const value = {
    currentProperties: [{id: 'bluebell', status: 'available', address: '5115 Bluebell Drive'}],
    publicationId: 'commit-baseline',
    occurredAt: '2026-11-30T12:00:00Z',
    sourceUrl: 'https://app.aminvestmentswv.com/properties.json',
    inventoryHash: 'sha256:baseline',
  };
  const baseline = await service.establishNoSendBaseline(value);
  assert.equal(baseline.baselineOnly, true);
  assert.deepEqual(baseline.events, []);
  assert.deepEqual(baseline.deliveries, []);
  await assert.rejects(service.establishNoSendBaseline(value), /already exists/);
});

test('ambiguous provider outcome is quarantined and never reported retryable', async () => {
  const store = memoryStore();
  const crypto = fakeCryptography();
  await store.transaction(async tx => {
    const pending = {
      id: 'sub-uncertain', channel: 'sms', scope: 'all', propertyId: null,
      statuses: ['available'], destinationHash: 'hash:+13045550100',
      destinationCiphertext: 'enc:+13045550100',
      managementTokenCiphertext: 'enc:mmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmm',
      status: 'active', verifiedAt: '2026-11-30T12:00:00Z',
      unsubscribedAt: null,
    };
    await tx.replacePendingSubscription(pending);
  });
  store.state.deliveries.push({
    key: 'delivery-uncertain', subscriptionId: 'sub-uncertain', channel: 'sms',
    propertyId: 'bluebell', status: 'available', address: '5115 Bluebell Drive',
  });
  const service = createPropertyAlertService({
    store,
    cryptography: crypto,
    providers: {sms: {send: async () => {
      throw Object.assign(new Error('unknown'), {category: 'delivery-unknown'});
    }}},
    deliveryGates: {
      mode: 'production', baselineVerified: true, storageVerified: true,
      optOutWebhookVerified: true, providerVerified: true, targetedTestAuthorized: true,
    },
  });
  assert.deepEqual(await service.deliverDue(), [
    {key: 'delivery-uncertain', status: 'manual-review'},
  ]);
  assert.deepEqual(store.state.uncertain, ['delivery-uncertain']);
});

test('verification outbox sends only behind gates and quarantines unknown outcomes', async () => {
  const store = memoryStore();
  const crypto = fakeCryptography();
  await store.transaction(async tx => tx.replacePendingSubscription({
    id: 'sub-verify', channel: 'sms', scope: 'all', propertyId: null,
    statuses: ['available'], destinationHash: 'hash:+13045550100',
    destinationCiphertext: 'enc:+13045550100', status: 'pending',
  }));
  store.state.verification.push({
    key: 'verify-key', subscriptionId: 'sub-verify', channel: 'sms',
    payloadCiphertext: 'enc:' + JSON.stringify({
      verificationToken: 'v'.repeat(40), managementToken: 'm'.repeat(40),
    }),
  });
  const service = createPropertyAlertService({
    store, cryptography: crypto,
    providers: {sms: {sendVerification: async () => {
      throw Object.assign(new Error('unknown'), {category: 'delivery-unknown'});
    }}},
    deliveryGates: {mode: 'production', baselineVerified: true, storageVerified: true,
      optOutWebhookVerified: true, providerVerified: true, targetedTestAuthorized: true},
  });
  assert.deepEqual(await service.deliverVerifications(), [
    {key: 'verify-key', status: 'manual-review'},
  ]);
  assert.deepEqual(store.state.verificationUncertain, ['verify-key']);
});
