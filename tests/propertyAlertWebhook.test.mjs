import assert from 'node:assert/strict';
import test from 'node:test';
import {webcrypto} from 'node:crypto';

import {
  parseQuoMessageWebhook,
  parseSmsWebhook,
  signQuoWebhookForTest,
  signWebhookForTest,
  verifyQuoWebhook,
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

test('verifies Quo Standard Webhooks headers over the exact raw body', async () => {
  const quoSecret = 'whsec_' + Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
  const deliveryId = 'msg_2P5j2M7k8x';
  const body = JSON.stringify({type: 'message.received'});
  const signature = await signQuoWebhookForTest(body, deliveryId, timestamp, quoSecret);
  const quoHeaders = new Headers({
    'webhook-id': deliveryId,
    'webhook-timestamp': timestamp,
    'webhook-signature': `v1,AAAA ${signature}`,
  });
  assert.deepEqual(await verifyQuoWebhook({
    body, headers: quoHeaders, secret: quoSecret, nowMs,
  }), {deliveryId, timestamp});
  await assert.rejects(verifyQuoWebhook({
    body: body + ' ', headers: quoHeaders, secret: quoSecret, nowMs,
  }), /mismatch/);
  await assert.rejects(verifyQuoWebhook({
    body, headers: quoHeaders, secret: 'not-a-quo-secret', nowMs,
  }), /secret/);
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


test('parses only inbound Quo messages for the configured AM Investments number', () => {
  const event = {
    id: 'EVc67ec998b35c41d388af50799aeeba3e',
    object: 'event',
    type: 'message.received',
    data: {object: {
      id: 'ACmessage1', object: 'message', direction: 'incoming',
      from: '+13045550100', to: ['+13048144808'], text: ' STOP ',
      phoneNumberId: 'PNAVg2GQY7',
    }},
  };
  assert.deepEqual(parseQuoMessageWebhook(JSON.stringify(event)), {
    eventId: event.id, from: '+13045550100', text: 'STOP',
  });
  assert.throws(() => parseQuoMessageWebhook(JSON.stringify({
    ...event, type: 'message.delivered',
  })), /invalid Quo/);
  assert.throws(() => parseQuoMessageWebhook(JSON.stringify({
    ...event, data: {object: {...event.data.object, phoneNumberId: 'PNother'}},
  })), /invalid Quo/);
  assert.throws(() => parseQuoMessageWebhook(JSON.stringify({
    ...event, data: {object: {...event.data.object, direction: 'outgoing'}},
  })), /invalid Quo/);
});
