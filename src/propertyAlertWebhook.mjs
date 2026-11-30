const encoder = new TextEncoder();

function requireHeader(headers, name) {
  const value = headers?.get?.(name) ?? headers?.[name] ?? headers?.[name.toLowerCase()];
  if (typeof value !== 'string' || !value) throw new Error('missing webhook signature header');
  return value;
}

function fromHex(value) {
  if (!/^[0-9a-f]{64}$/i.test(value)) throw new Error('invalid webhook signature');
  return Uint8Array.from(value.match(/../g), byte => Number.parseInt(byte, 16));
}

function equalBytes(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

async function hmac(secret, value) {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('webhook secret must be at least 32 characters');
  }
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    {name: 'HMAC', hash: 'SHA-256'},
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value)));
}

function fromBase64(value, name = 'base64 value') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new Error(`invalid ${name}`);
  }
  try {
    const binary = atob(value);
    return Uint8Array.from(binary, character => character.charCodeAt(0));
  } catch {
    throw new Error(`invalid ${name}`);
  }
}

function toBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export async function signWebhookForTest(body, timestamp, secret) {
  const bytes = await hmac(secret, `${timestamp}.${body}`);
  return 'v1=' + [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function verifySignedWebhook({
  body,
  headers,
  secret,
  nowMs = Date.now(),
  toleranceSeconds = 300,
}) {
  if (typeof body !== 'string') throw new Error('raw webhook body is required');
  const timestampText = requireHeader(headers, 'x-am-timestamp');
  const signatureText = requireHeader(headers, 'x-am-signature');
  if (!/^\d{10,13}$/.test(timestampText)) throw new Error('invalid webhook timestamp');
  const timestampNumber = Number(timestampText);
  const timestampMs = timestampText.length === 10 ? timestampNumber * 1000 : timestampNumber;
  if (!Number.isSafeInteger(timestampMs) ||
      Math.abs(nowMs - timestampMs) > toleranceSeconds * 1000) {
    throw new Error('stale webhook timestamp');
  }
  const match = /^v1=([0-9a-f]{64})$/i.exec(signatureText);
  if (!match) throw new Error('invalid webhook signature');
  const expected = await hmac(secret, `${timestampText}.${body}`);
  if (!equalBytes(expected, fromHex(match[1]))) throw new Error('webhook signature mismatch');
  return true;
}

/** Verify Quo's documented Standard Webhooks signature over the exact raw body. */
export async function verifyQuoWebhook({
  body,
  headers,
  secret,
  nowMs = Date.now(),
  toleranceSeconds = 300,
}) {
  if (typeof body !== 'string') throw new Error('raw webhook body is required');
  const deliveryId = requireHeader(headers, 'webhook-id');
  const timestampText = requireHeader(headers, 'webhook-timestamp');
  const signatureText = requireHeader(headers, 'webhook-signature');
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(deliveryId)) throw new Error('invalid webhook id');
  if (!/^\d{10}$/.test(timestampText)) throw new Error('invalid webhook timestamp');
  const timestampMs = Number(timestampText) * 1000;
  if (!Number.isSafeInteger(timestampMs) ||
      Math.abs(nowMs - timestampMs) > toleranceSeconds * 1000) {
    throw new Error('stale webhook timestamp');
  }
  if (typeof secret !== 'string' || !secret.startsWith('whsec_')) {
    throw new Error('invalid Quo webhook secret');
  }
  const keyBytes = fromBase64(secret.slice('whsec_'.length), 'Quo webhook secret');
  if (keyBytes.length < 16) throw new Error('invalid Quo webhook secret');
  const key = await crypto.subtle.importKey(
    'raw', keyBytes, {name: 'HMAC', hash: 'SHA-256'}, false, ['sign'],
  );
  const signed = `${deliveryId}.${timestampText}.${body}`;
  const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(signed)));
  const candidates = signatureText.split(/\s+/).map(entry => /^v1,([A-Za-z0-9+/]+={0,2})$/.exec(entry));
  if (!candidates.some(match => {
    if (!match) return false;
    try { return equalBytes(expected, fromBase64(match[1], 'webhook signature')); }
    catch { return false; }
  })) throw new Error('webhook signature mismatch');
  return {deliveryId, timestamp: timestampText};
}

export async function signQuoWebhookForTest(body, deliveryId, timestamp, secret) {
  const secretBytes = fromBase64(secret.replace(/^whsec_/, ''), 'Quo webhook secret');
  const key = await crypto.subtle.importKey(
    'raw', secretBytes, {name: 'HMAC', hash: 'SHA-256'}, false, ['sign'],
  );
  const signature = new Uint8Array(await crypto.subtle.sign(
    'HMAC', key, encoder.encode(`${deliveryId}.${timestamp}.${body}`),
  ));
  return `v1,${toBase64(signature)}`;
}

export function parseSmsWebhook(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error('invalid webhook JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid webhook payload');
  }
  const eventId = typeof parsed.eventId === 'string' && parsed.eventId.length <= 200
    ? parsed.eventId.trim() : '';
  const from = typeof parsed.from === 'string' && parsed.from.length <= 32
    ? parsed.from.trim() : '';
  const text = typeof parsed.text === 'string' && parsed.text.length <= 80
    ? parsed.text.trim() : '';
  if (!eventId || !from || !text) throw new Error('invalid webhook payload');
  return {eventId, from, text};
}


export function parseQuoMessageWebhook(body, expectedPhoneNumberId = 'PNAVg2GQY7') {
  let event;
  try { event = JSON.parse(body); } catch { throw new Error('invalid webhook JSON'); }
  const message = event?.data?.object;
  if (event?.object !== 'event' || event?.type !== 'message.received' ||
      typeof event.id !== 'string' || !/^EV[A-Za-z0-9]+$/.test(event.id) ||
      message?.object !== 'message' || message?.direction !== 'incoming' ||
      message?.phoneNumberId !== expectedPhoneNumberId ||
      typeof message.from !== 'string' || !/^\+[1-9]\d{7,14}$/.test(message.from) ||
      typeof message.text !== 'string' || !message.text.trim() ||
      message.text.length > 80) {
    throw new Error('invalid Quo webhook payload');
  }
  return {
    eventId: event.id,
    from: message.from,
    text: message.text.trim(),
  };
}
