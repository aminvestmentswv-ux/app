import {parseCarrotPropertyAlertForm} from './propertyAlertCarrotForm.mjs';
import {
  parseQuoMessageWebhook,
  verifyQuoWebhook,
  verifySignedWebhook,
} from './propertyAlertWebhook.mjs';

const JSON_LIMIT = 16_384;
const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'; form-action 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
};

function json(value, status = 200, extra = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', ...extra},
  });
}

function html(value, status = 200) {
  return new Response(value, {
    status,
    headers: {...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8'},
  });
}

function cors(origin) {
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '600',
    vary: 'origin',
  };
}

function safeOrigin(request, allowedOrigin) {
  const origin = request.headers.get('origin');
  const allowed = Array.isArray(allowedOrigin) ? allowedOrigin : [allowedOrigin];
  if (!allowed.includes(origin)) throw new Error('origin rejected');
  return origin;
}

async function rawBody(request, limit = JSON_LIMIT) {
  const length = Number(request.headers.get('content-length') ?? 0);
  if (Number.isFinite(length) && length > limit) throw new Error('body too large');
  const body = await request.text();
  if (body.length > limit) throw new Error('body too large');
  return body;
}

async function jsonBody(request) {
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '')) {
    throw new Error('content type rejected');
  }
  const body = await rawBody(request);
  try {
    const value = JSON.parse(body);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new Error('invalid JSON');
  }
}

function confirmationPage(success) {
  const heading = success ? 'Your property alerts are confirmed.' : 'This confirmation link is invalid or expired.';
  const copy = success
    ? 'You can use the unsubscribe link in any alert to stop messages.'
    : 'Return to the AM Investments property app to request a new link.';
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>AM Investments property alerts</title><body><main><h1>${heading}</h1><p>${copy}</p><p><a href="https://app.aminvestmentswv.com/">Back to properties</a></p></main></body></html>`;
}

function unsubscribePage(success) {
  const heading = success ? 'Property alerts stopped.' : 'This unsubscribe link is invalid or expired.';
  const copy = success
    ? 'No more email or text alerts will be sent for this subscription.'
    : 'Use the unsubscribe link from your most recent alert or contact AM Investments.';
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>AM Investments property alerts</title><body><main><h1>${heading}</h1><p>${copy}</p></main></body></html>`;
}

export function createPropertyAlertApi({
  service,
  allowedOrigin = 'https://app.aminvestmentswv.com',
  allowedCarrotOrigin = ['https://aminvestmentswv.com', 'https://www.aminvestmentswv.com'],
  smsWebhookSecret,
  emailWebhookSecret,
  inventoryWebhookSecret,
  now = () => Date.now(),
}) {
  if (!service) throw new TypeError('service is required');

  return {
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname === '/health') {
        return service.ready() ? json({status: 'ready'}) : json({status: 'disabled'}, 503);
      }

      if (request.method === 'OPTIONS' && url.pathname === '/v1/subscriptions') {
        try {
          const origin = safeOrigin(request, allowedOrigin);
          return new Response(null, {status: 204, headers: {...SECURITY_HEADERS, ...cors(origin)}});
        } catch {
          return new Response(null, {status: 403, headers: SECURITY_HEADERS});
        }
      }

      if (request.method === 'POST' && url.pathname === '/v1/subscriptions') {
        let origin;
        try {
          origin = safeOrigin(request, allowedOrigin);
          const payload = await jsonBody(request);
          await service.requestSubscription(payload, {
            origin,
            sourceIp: request.headers.get('cf-connecting-ip'),
            userAgent: request.headers.get('user-agent'),
          });
          // Never reveal whether the destination already exists.
          return json({status: 'pending-verification'}, 202, cors(origin));
        } catch {
          return json({error: 'The subscription request could not be accepted.'}, 400,
            origin ? cors(origin) : {});
        }
      }

      if (request.method === 'POST' && url.pathname === '/v1/subscriptions/carrot') {
        let origin;
        try {
          origin = safeOrigin(request, allowedCarrotOrigin);
          if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(
            request.headers.get('content-type') ?? '',
          )) throw new Error('content type rejected');
          const parsed = await parseCarrotPropertyAlertForm(await rawBody(request), {
            resolvePropertyByAddress: address => service.resolveVerifiedPropertyByAddress(address),
          });
          if (!parsed.honeypot) {
            for (const subscription of parsed.requests) {
              await service.requestSubscription(subscription, {origin, source: 'carrot-form-16'});
            }
          }
          return json({status: 'pending-verification'}, 202, cors(origin));
        } catch {
          return json({error: 'The subscription request could not be accepted.'}, 400,
            origin ? cors(origin) : {});
        }
      }

      if (request.method === 'GET' && url.pathname === '/v1/subscriptions/confirm') {
        try {
          const token = url.searchParams.get('token') ?? '';
          const confirmed = await service.confirmVerification(token);
          return html(confirmationPage(confirmed), confirmed ? 200 : 400);
        } catch {
          return html(confirmationPage(false), 400);
        }
      }

      if (request.method === 'GET' && url.pathname === '/v1/subscriptions/unsubscribe') {
        try {
          const token = url.searchParams.get('token') ?? '';
          const stopped = await service.unsubscribeByManagementToken(token);
          return html(unsubscribePage(stopped), stopped ? 200 : 400);
        } catch {
          return html(unsubscribePage(false), 400);
        }
      }

      if (request.method === 'POST' && url.pathname === '/v1/webhooks/sms') {
        try {
          const body = await rawBody(request);
          const verified = await verifyQuoWebhook({
            body,
            headers: request.headers,
            secret: smsWebhookSecret,
            nowMs: now(),
          });
          const event = parseQuoMessageWebhook(body);
          await service.receiveSms({...event, eventId: `quo:${verified.deliveryId}`});
          return json({status: 'accepted'}, 202);
        } catch {
          return json({error: 'invalid webhook'}, 401);
        }
      }

      if (request.method === 'POST' && url.pathname === '/v1/webhooks/email') {
        try {
          const body = await rawBody(request);
          await verifySignedWebhook({
            body,
            headers: request.headers,
            secret: emailWebhookSecret,
            nowMs: now(),
          });
          const event = JSON.parse(body);
          if (!event || typeof event.eventId !== 'string' ||
              !['unsubscribe', 'bounce', 'complaint'].includes(event.type) ||
              typeof event.subscriptionId !== 'string') {
            throw new Error('invalid email event');
          }
          await service.receiveEmailEvent({
            eventId: event.eventId,
            type: event.type,
            subscriptionId: event.subscriptionId,
          });
          return json({status: 'accepted'}, 202);
        } catch {
          return json({error: 'invalid webhook'}, 401);
        }
      }

      if (request.method === 'POST' && url.pathname === '/v1/inventory/publications') {
        try {
          const body = await rawBody(request, 1_048_576);
          await verifySignedWebhook({body, headers: request.headers,
            secret: inventoryWebhookSecret, nowMs: now()});
          const payload = JSON.parse(body);
          if (!payload || !Array.isArray(payload.properties) || payload.properties.length > 2000 ||
              typeof payload.publicationId !== 'string' || payload.publicationId.length > 160 ||
              typeof payload.occurredAt !== 'string' || payload.occurredAt.length > 80 ||
              typeof payload.sourceUrl !== 'string' ||
              payload.sourceUrl !== 'https://app.aminvestmentswv.com/properties.json' ||
              typeof payload.inventoryHash !== 'string' || payload.inventoryHash.length > 160) {
            throw new Error('invalid verified publication');
          }
          await service.processCurrentVerifiedPublication({
            currentProperties: payload.properties,
            publicationId: payload.publicationId,
            occurredAt: payload.occurredAt,
            sourceUrl: payload.sourceUrl,
            inventoryHash: payload.inventoryHash,
          });
          return json({status: 'accepted'}, 202);
        } catch {
          return json({error: 'invalid verified publication'}, 401);
        }
      }

      return json({error: 'not found'}, 404);
    },
  };
}
