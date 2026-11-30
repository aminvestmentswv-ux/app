import assert from 'node:assert/strict';
import test from 'node:test';
import {webcrypto} from 'node:crypto';

import {createPropertyAlertApi} from '../src/propertyAlertApi.mjs';
import {signQuoWebhookForTest, signWebhookForTest} from '../src/propertyAlertWebhook.mjs';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const origin = 'https://app.aminvestmentswv.com';
const secret = 'test-only-secret-that-is-longer-than-thirty-two-characters';
const timestamp = '1796040000';
const nowMs = Number(timestamp) * 1000;

function fakeService(overrides = {}) {
  const calls = [];
  return {
    calls,
    ready: () => false,
    requestSubscription: async (...args) => calls.push(['request', ...args]),
    resolveVerifiedPropertyByAddress: async address => address.startsWith('2810') ? 'washington' : null,
    confirmVerification: async token => token === 'good',
    unsubscribeByManagementToken: async token => token === 'manage',
    receiveSms: async event => calls.push(['sms', event]),
    receiveEmailEvent: async event => calls.push(['email', event]),
    processCurrentVerifiedPublication: async value => calls.push(['publication', value]),
    ...overrides,
  };
}

test('health stays disabled until the private service reports ready', async () => {
  const api = createPropertyAlertApi({service: fakeService(), smsWebhookSecret: secret,
    emailWebhookSecret: secret});
  assert.equal((await api.fetch(new Request('https://alerts.invalid/health'))).status, 503);
  const ready = createPropertyAlertApi({service: fakeService({ready: () => true}),
    smsWebhookSecret: secret, emailWebhookSecret: secret});
  assert.equal((await ready.fetch(new Request('https://alerts.invalid/health'))).status, 200);
});

test('subscription requests require the exact buyer-app origin and return no enumeration data', async () => {
  const service = fakeService();
  const api = createPropertyAlertApi({service, smsWebhookSecret: secret,
    emailWebhookSecret: secret});
  const payload = JSON.stringify({channel: 'email', destination: 'buyer@example.com'});

  const rejected = await api.fetch(new Request('https://alerts.invalid/v1/subscriptions', {
    method: 'POST',
    headers: {'content-type': 'application/json', origin: 'https://evil.example'},
    body: payload,
  }));
  assert.equal(rejected.status, 400);
  assert.equal(service.calls.length, 0);

  const accepted = await api.fetch(new Request('https://alerts.invalid/v1/subscriptions', {
    method: 'POST',
    headers: {'content-type': 'application/json', origin},
    body: payload,
  }));
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), {status: 'pending-verification'});
  assert.equal(service.calls[0][0], 'request');
  assert.equal(accepted.headers.get('access-control-allow-origin'), origin);
});

test('confirmation and unsubscribe links do not expose tokens or records', async () => {
  const api = createPropertyAlertApi({service: fakeService(), smsWebhookSecret: secret,
    emailWebhookSecret: secret});
  const confirmed = await api.fetch(new Request(
    'https://alerts.invalid/v1/subscriptions/confirm?token=good'));
  assert.equal(confirmed.status, 200);
  assert.doesNotMatch(await confirmed.text(), /token=good/);

  const invalid = await api.fetch(new Request(
    'https://alerts.invalid/v1/subscriptions/confirm?token=bad'));
  assert.equal(invalid.status, 400);

  const stopped = await api.fetch(new Request(
    'https://alerts.invalid/v1/subscriptions/unsubscribe?token=manage'));
  assert.equal(stopped.status, 200);
  assert.match(await stopped.text(), /alerts stopped/i);
});

test('signed SMS webhook accepts STOP payload and rejects tampering', async () => {
  const service = fakeService();
  const quoSecret = 'whsec_' + Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
  const api = createPropertyAlertApi({service, smsWebhookSecret: quoSecret,
    emailWebhookSecret: secret, now: () => nowMs});
  const body = JSON.stringify({
    id: 'EVc67ec998b35c41d388af50799aeeba3e', object: 'event', type: 'message.received',
    data: {object: {id: 'ACmessage1', object: 'message', direction: 'incoming',
      from: '+13045550100', to: ['+13048144808'], text: 'STOP', phoneNumberId: 'PNAVg2GQY7'}},
  });
  const signature = await signQuoWebhookForTest(body, 'delivery-1', timestamp, quoSecret);
  const accepted = await api.fetch(new Request('https://alerts.invalid/v1/webhooks/sms', {
    method: 'POST',
    headers: {'webhook-id': 'delivery-1', 'webhook-timestamp': timestamp,
      'webhook-signature': signature},
    body,
  }));
  assert.equal(accepted.status, 202);
  assert.deepEqual(service.calls[0], ['sms', {
    eventId: 'quo:delivery-1', from: '+13045550100', text: 'STOP',
  }]);

  const rejected = await api.fetch(new Request('https://alerts.invalid/v1/webhooks/sms', {
    method: 'POST',
    headers: {'webhook-id': 'delivery-1', 'webhook-timestamp': timestamp,
      'webhook-signature': signature},
    body: body + ' ',
  }));
  assert.equal(rejected.status, 401);
});

test('native Carrot form 16 enrolls selected channels and ignores analytics fields', async () => {
  const service = fakeService();
  const api = createPropertyAlertApi({service, smsWebhookSecret: secret, emailWebhookSecret: secret});
  const body = new URLSearchParams({
    is_submit: '16', gform_submit: '16', input_2: 'One Coming Soon property',
    input_3: '2810 Washington Avenue, St. Albans, WV',
    input_4: 'Email and text message', input_5: 'buyer@example.com',
    input_6: '3045550100', 'input_7.1': 'Consent given for selected channel(s)',
    input_8: '', utm_source: 'ignored',
  });
  const response = await api.fetch(new Request('https://alerts.invalid/v1/subscriptions/carrot', {
    method: 'POST', origin: 'https://www.aminvestmentswv.com',
    headers: {'content-type': 'application/x-www-form-urlencoded',
      origin: 'https://www.aminvestmentswv.com'}, body,
  }));
  assert.equal(response.status, 202);
  assert.equal(service.calls.length, 2);
  assert.deepEqual(service.calls.map(call => call[1].channel), ['email', 'sms']);
  assert.equal(service.calls[0][1].propertyId, 'washington');
  assert.doesNotMatch(JSON.stringify(service.calls), /utm/);
});

test('signed email unsubscribe/bounce/complaint webhooks are accepted idempotently by event id', async () => {
  const service = fakeService();
  const api = createPropertyAlertApi({service, smsWebhookSecret: secret,
    emailWebhookSecret: secret, now: () => nowMs});
  const body = JSON.stringify({
    eventId: 'email-1',
    subscriptionId: 'sub-1',
    type: 'unsubscribe',
  });
  const signature = await signWebhookForTest(body, timestamp, secret);
  const response = await api.fetch(new Request('https://alerts.invalid/v1/webhooks/email', {
    method: 'POST',
    headers: {'x-am-timestamp': timestamp, 'x-am-signature': signature},
    body,
  }));
  assert.equal(response.status, 202);
  assert.deepEqual(service.calls[0], ['email', {
    eventId: 'email-1',
    subscriptionId: 'sub-1',
    type: 'unsubscribe',
  }]);
});

test('unknown routes and oversized subscription bodies fail closed', async () => {
  const service = fakeService();
  const api = createPropertyAlertApi({service, smsWebhookSecret: secret,
    emailWebhookSecret: secret});
  assert.equal((await api.fetch(new Request('https://alerts.invalid/unknown'))).status, 404);
  const response = await api.fetch(new Request('https://alerts.invalid/v1/subscriptions', {
    method: 'POST',
    headers: {'content-type': 'application/json', origin},
    body: JSON.stringify({value: 'x'.repeat(17_000)}),
  }));
  assert.equal(response.status, 400);
  assert.equal(service.calls.length, 0);
});

test('signed verified-inventory handoff reaches transition service without enabling sends', async () => {
  const service = fakeService();
  const api = createPropertyAlertApi({service, smsWebhookSecret: secret,
    emailWebhookSecret: secret, inventoryWebhookSecret: secret, now: () => nowMs});
  const payload = {
    publicationId: 'commit-123', occurredAt: '2026-11-30T12:00:00Z',
    sourceUrl: 'https://app.aminvestmentswv.com/properties.json', inventoryHash: 'sha256:123',
    properties: [{id: 'bluebell', status: 'available', address: '5115 Bluebell Drive'}],
  };
  const body = JSON.stringify(payload);
  const signature = await signWebhookForTest(body, timestamp, secret);
  const response = await api.fetch(new Request('https://alerts.invalid/v1/inventory/publications', {
    method: 'POST', headers: {'x-am-timestamp': timestamp, 'x-am-signature': signature}, body,
  }));
  assert.equal(response.status, 202);
  assert.deepEqual(service.calls[0], ['publication', {
    currentProperties: payload.properties, publicationId: payload.publicationId,
    occurredAt: payload.occurredAt, sourceUrl: payload.sourceUrl,
    inventoryHash: payload.inventoryHash,
  }]);
});
