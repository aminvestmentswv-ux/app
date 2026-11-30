function requireHttps(value, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`${name} must be a valid URL`);
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new TypeError(`${name} must be a credential-free HTTPS URL`);
  }
  return url.href;
}

function requireToken(value) {
  if (typeof value !== 'string' || value.length < 24 || /\s/.test(value)) {
    throw new TypeError('provider token is missing or malformed');
  }
  return value;
}

function messageText(delivery, managementUrl) {
  const label = delivery.status === 'coming-soon'
    ? 'Coming soon'
    : 'New available property';
  return {
    label,
    text: `${label}: ${delivery.address}. View: https://app.aminvestmentswv.com/?property=${encodeURIComponent(delivery.propertyId)}`,
    unsubscribeUrl: managementUrl,
  };
}

export function createHttpAlertProvider({
  channel,
  endpoint,
  bearerToken,
  unsubscribeBaseUrl,
  fetchImpl = fetch,
  timeoutMs = 20_000,
}) {
  if (!['email', 'sms'].includes(channel)) throw new TypeError('unsupported provider channel');
  const target = requireHttps(endpoint, 'provider endpoint');
  const unsubscribeBase = requireHttps(unsubscribeBaseUrl, 'unsubscribe base URL');
  const token = requireToken(bearerToken);

  return {
    async send({destination, managementToken, delivery, idempotencyKey}) {
      if (typeof destination !== 'string' || !destination ||
          typeof managementToken !== 'string' || managementToken.length < 32 ||
          typeof idempotencyKey !== 'string' || !idempotencyKey) {
        throw Object.assign(new Error('invalid provider request'), {category: 'invalid-request'});
      }
      const unsubscribeUrl = unsubscribeBase +
        (unsubscribeBase.includes('?') ? '&' : '?') +
        'token=' + encodeURIComponent(managementToken);
      const content = messageText(delivery, unsubscribeUrl);
      const payload = channel === 'email'
        ? {
            channel,
            to: destination,
            subject: content.label + ' from AM Investments',
            text: content.text + `\n\nUnsubscribe: ${content.unsubscribeUrl}`,
            unsubscribeUrl: content.unsubscribeUrl,
          }
        : {
            channel,
            to: destination,
            text: `${content.text} Reply STOP to end.`,
          };

      let response;
      try {
        response = await fetchImpl(target, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            authorization: 'Bearer ' + token,
            'content-type': 'application/json',
            'idempotency-key': idempotencyKey,
          },
          body: JSON.stringify(payload),
        });
      } catch {
        throw Object.assign(new Error('provider transport failed'), {category: 'transport'});
      }
      if (!response.ok) {
        const category = response.status === 429 || response.status >= 500
          ? 'provider-transient'
          : 'provider-permanent';
        throw Object.assign(new Error('provider request failed'), {category});
      }
      const messageId = response.headers.get('x-message-id') ?? idempotencyKey;
      return {messageId: messageId.slice(0, 300)};
    },
  };
}

export function disabledProviders() {
  const disabled = {
    async send() {
      throw Object.assign(new Error('provider disabled'), {category: 'provider-disabled'});
    },
  };
  return {email: disabled, sms: disabled};
}
