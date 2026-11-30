import assert from 'node:assert/strict';
import test from 'node:test';
import {webcrypto} from 'node:crypto';

import {
  parseSmsWebhook,
  signWebhookForTest,
  verifySignedWebhook,
} from '../src/propertyAlertWebhook.mjs';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const secret = 'test-only-secret-that-is-longer-than-thirty-two-characters';
const timestamp = '1796040000';
const nowMs = Number(timestamp) * 1000;

function headers(signature, stamp = timestamp) {
  return new Headers({
    'x-am-timestamp': stamp,
    'x-am-signature': signature,
  });
}

test('accepts an exact fresh signed webhook body', async () => {
  const body = JSON.stringify({eventId: 'evt-1', from: '+13045550100', text: 'STOP'});
  const signature = await signWebhookForTest(body, timestamp, secret);
  assert.equal(await verifySignedWebhook({
    body,
    headers: headers(signature),
    secret,
    nowMs,
  }), true);
});

test('rejects body tampering, wrong secret, stale timestamp, and malformed signatures', async () => {
  const body = JSON.stringify({eventId: 'evt-1', from: '+13045550100', text: 'STOP'});
  const signature = await signWebhookForTest(body, timestamp, secret);
  await assert.rejects(verifySignedWebhook({
    body: body + ' ',
    headers: headers(signature),
    secret,
    nowMs,
  }), /mismatch/);
  await assert.rejects(verifySignedWebhook({
    body,
    headers: headers(signature),
    secret: 'different-secret-that-is-also-at-least-thirty-two-characters',
    nowMs,
  }), /mismatch/);
  await assert.rejects(verifySignedWebhook({
    body,
    headers: headers(signature, String(Number(timestamp) - 1000)),
    secret,
    nowMs,
  }), /stale/);
  await assert.rejects(verifySignedWebhook({
    body,
    headers: headers('v1=not-hex'),
    secret,
    nowMs,
  }), /invalid webhook signature/);
});

test('parses only bounded SMS webhook fields', () => {
  assert.deepEqual(parseSmsWebhook(JSON.stringify({
    eventId: ' evt-1 ',
    from: ' +13045550100 ',
    text: ' STOP ',
    ignored: 'not retained',
  })), {eventId: 'evt-1', from: '+13045550100', text: 'STOP'});
  assert.throws(() => parseSmsWebhook('not json'), /JSON/);
  assert.throws(() => parseSmsWebhook(JSON.stringify({
    eventId: 'evt-1',
    from: '+13045550100',
    text: 'x'.repeat(81),
  })), /payload/);
});
