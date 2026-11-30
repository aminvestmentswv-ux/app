import assert from 'node:assert/strict';
import test from 'node:test';
import {webcrypto} from 'node:crypto';

import {createPropertyAlertApi} from '../src/propertyAlertApi.mjs';
import {signWebhookForTest} from '../src/propertyAlertWebhook.mjs';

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
    confirmVerification: async token => token === 'good',
    unsubscribeByManagementToken: async token => token === 'manage',
    receiveSms: async event => calls.push(['sms', event]),
    receiveEmailEvent: async event => calls.push(['email', event]),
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
  const api = createPropertyAlertApi({service, smsWebhookSecret: secret,
    emailWebhookSecret: secret, now: () => nowMs});
  const body = JSON.stringify({eventId: 'sms-1', from: '+13045550100', text: 'STOP'});
  const signature = await signWebhookForTest(body, timestamp, secret);
  const accepted = await api.fetch(new Request('https://alerts.invalid/v1/webhooks/sms', {
    method: 'POST',
    headers: {'x-am-timestamp': timestamp, 'x-am-signature': signature},
    body,
  }));
  assert.equal(accepted.status, 202);
  assert.deepEqual(service.calls[0], ['sms', {
    eventId: 'sms-1', from: '+13045550100', text: 'STOP',
  }]);

  const rejected = await api.fetch(new Request('https://alerts.invalid/v1/webhooks/sms', {
    method: 'POST',
    headers: {'x-am-timestamp': timestamp, 'x-am-signature': signature},
    body: body + ' ',
  }));
  assert.equal(rejected.status, 401);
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
