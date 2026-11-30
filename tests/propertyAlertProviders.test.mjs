import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createGmailAlertProvider,
  createGoogleOAuthAccessTokenProvider,
  createHttpAlertProvider,
  createQuoSmsProvider,
  disabledProviders,
} from '../src/propertyAlertProviders.mjs';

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


test('Quo adapter uses documented raw API-key auth and exact SMS body', async () => {
  let observed;
  const provider = createQuoSmsProvider({
    apiKey: 'quo-test-key-with-enough-characters',
    from: 'PNAVg2GQY7',
    confirmationBaseUrl: 'https://alerts.example/v1/subscriptions/confirm',
    fetchImpl: async (url, options) => {
      observed = {url, options};
      return Response.json({data: {id: 'AC-message-1'}}, {status: 202});
    },
  });
  assert.deepEqual(await provider.send({
    destination: '+13045550100',
    managementToken: 'm'.repeat(40),
    delivery: {...delivery, status: 'coming-soon'},
    idempotencyKey: 'quo-delivery-key',
  }), {messageId: 'AC-message-1'});
  assert.equal(observed.url, 'https://api.quo.com/v1/messages');
  assert.equal(observed.options.headers.authorization, 'quo-test-key-with-enough-characters');
  assert.equal(observed.options.headers['x-am-delivery-key'], 'quo-delivery-key');
  const body = JSON.parse(observed.options.body);
  assert.deepEqual(body.to, ['+13045550100']);
  assert.equal(body.from, 'PNAVg2GQY7');
  assert.match(body.content, /Reply STOP to end\.$/);
  assert.equal(Object.hasOwn(body, 'channel'), false);
  assert.equal(Object.hasOwn(body, 'phoneNumberId'), false);
});

test('Quo verification message uses the confirmation token and STOP disclosure', async () => {
  let body;
  const provider = createQuoSmsProvider({
    apiKey: 'quo-test-key-with-enough-characters',
    confirmationBaseUrl: 'https://alerts.example/v1/subscriptions/confirm',
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return Response.json({data: {id: 'AC-verify-1'}}, {status: 202});
    },
  });
  assert.deepEqual(await provider.sendVerification({
    destination: '+13045550100', verificationToken: 'v'.repeat(40),
    managementToken: 'm'.repeat(40), idempotencyKey: 'verify-key',
  }), {messageId: 'AC-verify-1'});
  assert.match(body.content, /subscriptions\/confirm\?token=/);
  assert.match(body.content, /Reply STOP to end/);
});

test('Quo ambiguous transport or malformed success is never retryable', async () => {
  const network = createQuoSmsProvider({
    apiKey: 'quo-test-key-with-enough-characters',
    fetchImpl: async () => { throw new Error('private transport detail'); },
  });
  await assert.rejects(network.send({
    destination: '+13045550100', managementToken: 'm'.repeat(40),
    delivery, idempotencyKey: 'quo-key',
  }), error => error.category === 'delivery-unknown' &&
    !error.message.includes('private transport detail'));

  const malformed = createQuoSmsProvider({
    apiKey: 'quo-test-key-with-enough-characters',
    fetchImpl: async () => Response.json({data: {}}, {status: 202}),
  });
  await assert.rejects(malformed.send({
    destination: '+13045550100', managementToken: 'm'.repeat(40),
    delivery, idempotencyKey: 'quo-key',
  }), error => error.category === 'delivery-unknown');
});

test('Gmail adapter produces RFC message with one-click unsubscribe and correlation', async () => {
  let observed;
  const provider = createGmailAlertProvider({
    accessTokenProvider: async () => 'google-access-token-with-enough-characters',
    unsubscribeBaseUrl: 'https://alerts.example/v1/subscriptions/unsubscribe',
    confirmationBaseUrl: 'https://alerts.example/v1/subscriptions/confirm',
    fetchImpl: async (url, options) => {
      observed = {url, options};
      return Response.json({id: 'gmail-message-1'}, {status: 200});
    },
  });
  assert.deepEqual(await provider.send({
    destination: 'buyer@example.com',
    managementToken: 'm'.repeat(40),
    delivery,
    idempotencyKey: 'gmail-delivery-key',
  }), {messageId: 'gmail-message-1'});
  assert.equal(observed.options.headers.authorization,
    'Bearer google-access-token-with-enough-characters');
  const raw = JSON.parse(observed.options.body).raw;
  const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - raw.length % 4) % 4);
  const message = Buffer.from(padded, 'base64').toString('utf8');
  assert.match(message, /^From: AM Investments <aminvestmentswv@gmail\.com>/);
  assert.match(message, /List-Unsubscribe: <https:\/\/alerts\.example\/v1\/subscriptions\/unsubscribe\?token=/);
  assert.match(message, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
  assert.match(message, /X-AM-Delivery-Key: gmail-delivery-key/);
});

test('Google OAuth refresh provider caches bounded access tokens', async () => {
  let calls = 0;
  const provider = createGoogleOAuthAccessTokenProvider({
    clientId: 'google-client-id',
    clientSecret: 'google-client-secret',
    refreshToken: 'google-refresh-token',
    fetchImpl: async (_url, options) => {
      calls += 1;
      assert.match(options.body, /grant_type=refresh_token/);
      return Response.json({
        access_token: 'google-access-token-with-enough-characters',
        expires_in: 3600,
      });
    },
    clock: () => 1_000,
  });
  assert.equal(await provider(), 'google-access-token-with-enough-characters');
  assert.equal(await provider(), 'google-access-token-with-enough-characters');
  assert.equal(calls, 1);
});
