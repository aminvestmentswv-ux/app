import assert from 'node:assert/strict';
import test from 'node:test';

import {createHttpAlertProvider, disabledProviders} from '../src/propertyAlertProviders.mjs';

const token = 'test-provider-token-with-enough-characters';
const base = {
  endpoint: 'https://provider.example/send',
  bearerToken: token,
  unsubscribeBaseUrl: 'https://alerts.example/v1/subscriptions/unsubscribe',
};
const delivery = {
  key: 'property-alert:v1:event:sub:email',
  propertyId: 'bluebell',
  status: 'available',
  address: '5115 Bluebell Drive',
};

test('email adapter sends bounded transactional content with idempotency and unsubscribe', async () => {
  let observed;
  const provider = createHttpAlertProvider({
    channel: 'email',
    ...base,
    fetchImpl: async (url, options) => {
      observed = {url, options};
      return new Response(null, {status: 202, headers: {'x-message-id': 'email-1'}});
    },
  });
  assert.deepEqual(await provider.send({
    destination: 'buyer@example.com',
    managementToken: 'm'.repeat(40),
    delivery,
    idempotencyKey: delivery.key,
  }), {messageId: 'email-1'});
  assert.equal(observed.url, base.endpoint);
  assert.equal(observed.options.redirect, 'error');
  assert.equal(observed.options.headers['idempotency-key'], delivery.key);
  assert.doesNotMatch(observed.options.body, new RegExp(token));
  const body = JSON.parse(observed.options.body);
  assert.equal(body.to, 'buyer@example.com');
  assert.match(body.unsubscribeUrl, /token=/);
  assert.match(body.text, /Unsubscribe/);
});

test('SMS adapter includes STOP and no email management URL', async () => {
  let payload;
  const provider = createHttpAlertProvider({
    channel: 'sms',
    ...base,
    fetchImpl: async (_url, options) => {
      payload = JSON.parse(options.body);
      return new Response(null, {status: 200});
    },
  });
  await provider.send({
    destination: '+13045550100',
    managementToken: 'm'.repeat(40),
    delivery: {...delivery, status: 'coming-soon'},
    idempotencyKey: 'sms-key',
  });
  assert.equal(payload.channel, 'sms');
  assert.match(payload.text, /Reply STOP to end/);
  assert.equal(Object.hasOwn(payload, 'unsubscribeUrl'), false);
});

test('adapter rejects non-HTTPS endpoints and malformed credentials', () => {
  assert.throws(() => createHttpAlertProvider({
    channel: 'email',
    ...base,
    endpoint: 'http://provider.example/send',
  }), /HTTPS/);
  assert.throws(() => createHttpAlertProvider({
    channel: 'email',
    ...base,
    bearerToken: 'short',
  }), /token/);
});

test('provider failures expose only safe categories and never response bodies', async () => {
  const transient = createHttpAlertProvider({
    channel: 'email',
    ...base,
    fetchImpl: async () => new Response('private provider details', {status: 503}),
  });
  await assert.rejects(transient.send({
    destination: 'buyer@example.com',
    managementToken: 'm'.repeat(40),
    delivery,
    idempotencyKey: delivery.key,
  }), error => error.category === 'provider-transient' &&
    !error.message.includes('private provider details'));

  const permanent = createHttpAlertProvider({
    channel: 'email',
    ...base,
    fetchImpl: async () => new Response(null, {status: 400}),
  });
  await assert.rejects(permanent.send({
    destination: 'buyer@example.com',
    managementToken: 'm'.repeat(40),
    delivery,
    idempotencyKey: delivery.key,
  }), error => error.category === 'provider-permanent');
});

test('disabled provider never sends', async () => {
  await assert.rejects(disabledProviders().email.send(), error =>
    error.category === 'provider-disabled');
});
