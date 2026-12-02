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


function safeProviderFailure(status) {
  return status === 429 || status >= 500 ? 'provider-transient' : 'provider-permanent';
}

async function providerFetch(fetchImpl, url, options, timeoutMs) {
  try {
    return await fetchImpl(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    // The provider may have accepted the request before the transport failed.
    // This category must never be automatically retried.
    throw Object.assign(new Error('provider outcome unknown'), {category: 'delivery-unknown'});
  }
}

function validateDeliveryRequest({destination, managementToken, idempotencyKey}) {
  if (typeof destination !== 'string' || !destination ||
      typeof managementToken !== 'string' || managementToken.length < 32 ||
      typeof idempotencyKey !== 'string' || !idempotencyKey) {
    throw Object.assign(new Error('invalid provider request'), {category: 'invalid-request'});
  }
}

function verificationUrl(base, token) {
  return base + (base.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token);
}

export function createQuoSmsProvider({
  apiKey,
  from = 'PNAVg2GQY7',
  endpoint = 'https://api.quo.com/v1/messages',
  confirmationBaseUrl,
  fetchImpl = fetch,
  timeoutMs = 20_000,
}) {
  const target = requireHttps(endpoint, 'Quo endpoint');
  const token = requireToken(apiKey);
  const confirmationBase = confirmationBaseUrl
    ? requireHttps(confirmationBaseUrl, 'confirmation base URL') : null;
  if (!/^PN[A-Za-z0-9]+$/.test(from) && !/^\+[1-9]\d{7,14}$/.test(from)) {
    throw new TypeError('Quo sender must be a phone-number ID or E.164 number');
  }
  return {
    idempotencyMode: 'outbox-no-retry-unknown',
    async send(request) {
      validateDeliveryRequest(request);
      if (!/^\+[1-9]\d{7,14}$/.test(request.destination)) {
        throw Object.assign(new Error('invalid SMS destination'), {category: 'invalid-request'});
      }
      const content = messageText(request.delivery, null);
      const body = {
        content: `${content.text} Reply STOP to end.`,
        from,
        to: [request.destination],
      };
      const response = await providerFetch(fetchImpl, target, {
        method: 'POST',
        headers: {
          authorization: token,
          'content-type': 'application/json',
          // Quo does not document provider idempotency. This is correlation only;
          // the outbox must quarantine an unknown transport result.
          'x-am-delivery-key': request.idempotencyKey,
        },
        body: JSON.stringify(body),
      }, timeoutMs);
      if (!response.ok) {
        throw Object.assign(new Error('provider request failed'), {
          category: safeProviderFailure(response.status),
        });
      }
      let data;
      try { data = await response.json(); } catch {
        throw Object.assign(new Error('provider response invalid'), {category: 'delivery-unknown'});
      }
      const messageId = data?.data?.id;
      if (typeof messageId !== 'string' || !messageId || messageId.length > 300) {
        throw Object.assign(new Error('provider response invalid'), {category: 'delivery-unknown'});
      }
      return {messageId};
    },
    async sendVerification(request) {
      validateDeliveryRequest({...request, managementToken: request.managementToken});
      if (!confirmationBase || typeof request.verificationToken !== 'string' ||
          request.verificationToken.length < 32 || !/^\+[1-9]\d{7,14}$/.test(request.destination)) {
        throw Object.assign(new Error('invalid verification request'), {category: 'invalid-request'});
      }
      const response = await providerFetch(fetchImpl, target, {
        method: 'POST',
        headers: {authorization: token, 'content-type': 'application/json',
          'x-am-delivery-key': request.idempotencyKey},
        body: JSON.stringify({
          content: `Confirm AM Investments property alerts: ${verificationUrl(confirmationBase, request.verificationToken)} Reply STOP to end.`,
          from, to: [request.destination],
        }),
      }, timeoutMs);
      if (!response.ok) throw Object.assign(new Error('provider request failed'), {
        category: safeProviderFailure(response.status),
      });
      let data;
      try { data = await response.json(); } catch {
        throw Object.assign(new Error('provider response invalid'), {category: 'delivery-unknown'});
      }
      if (typeof data?.data?.id !== 'string' || !data.data.id || data.data.id.length > 300) {
        throw Object.assign(new Error('provider response invalid'), {category: 'delivery-unknown'});
      }
      return {messageId: data.data.id};
    },
  };
}

function encodeBase64Url(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function createGoogleOAuthAccessTokenProvider({
  clientId,
  clientSecret,
  refreshToken,
  tokenEndpoint = 'https://oauth2.googleapis.com/token',
  fetchImpl = fetch,
  clock = () => Date.now(),
}) {
  const endpoint = requireHttps(tokenEndpoint, 'Google token endpoint');
  for (const [name, value] of Object.entries({clientId, clientSecret, refreshToken})) {
    if (typeof value !== 'string' || value.length < 8 || /[\r\n]/.test(value)) {
      throw new TypeError(`${name} is missing or malformed`);
    }
  }
  let cached = null;
  return async () => {
    if (cached && cached.expiresAt - 60_000 > clock()) return cached.token;
    const response = await providerFetch(fetchImpl, endpoint, {
      method: 'POST',
      headers: {'content-type': 'application/x-www-form-urlencoded'},
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
    }, 20_000);
    if (!response.ok) {
      throw Object.assign(new Error('Google token refresh failed'), {
        category: safeProviderFailure(response.status),
      });
    }
    let payload;
    try { payload = await response.json(); } catch {
      throw Object.assign(new Error('Google token response invalid'), {category: 'provider-permanent'});
    }
    if (typeof payload?.access_token !== 'string' || payload.access_token.length < 20) {
      throw Object.assign(new Error('Google token response invalid'), {category: 'provider-permanent'});
    }
    const expiresIn = Number(payload.expires_in);
    cached = {
      token: payload.access_token,
      expiresAt: clock() + (Number.isFinite(expiresIn) ? expiresIn : 3600) * 1000,
    };
    return cached.token;
  };
}

export function createGmailAlertProvider({
  accessTokenProvider,
  from = 'aminvestmentswv@gmail.com',
  endpoint = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
  unsubscribeBaseUrl,
  confirmationBaseUrl,
  fetchImpl = fetch,
  timeoutMs = 20_000,
}) {
  const target = requireHttps(endpoint, 'Gmail endpoint');
  const unsubscribeBase = requireHttps(unsubscribeBaseUrl, 'unsubscribe base URL');
  const confirmationBase = confirmationBaseUrl
    ? requireHttps(confirmationBaseUrl, 'confirmation base URL') : null;
  if (typeof accessTokenProvider !== 'function') throw new TypeError('access token provider is required');
  if (!/^[^\s@\r\n]+@[^\s@\r\n]+\.[^\s@\r\n]+$/.test(from)) {
    throw new TypeError('Gmail sender is invalid');
  }
  return {
    idempotencyMode: 'outbox-no-retry-unknown',
    async send(request) {
      validateDeliveryRequest(request);
      if (!/^[^\s@\r\n]+@[^\s@\r\n]+\.[^\s@\r\n]+$/.test(request.destination)) {
        throw Object.assign(new Error('invalid email destination'), {category: 'invalid-request'});
      }
      const unsubscribeUrl = unsubscribeBase +
        (unsubscribeBase.includes('?') ? '&' : '?') +
        'token=' + encodeURIComponent(request.managementToken);
      const content = messageText(request.delivery, unsubscribeUrl);
      const message = [
        `From: AM Investments <${from}>`,
        `To: ${request.destination}`,
        `Subject: ${content.label} from AM Investments`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=UTF-8',
        `List-Unsubscribe: <${unsubscribeUrl}>`,
        'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
        `X-AM-Delivery-Key: ${request.idempotencyKey}`,
        '',
        `${content.text}\r\n\r\nUnsubscribe: ${unsubscribeUrl}`,
      ].join('\r\n');
      const accessToken = await accessTokenProvider();
      const response = await providerFetch(fetchImpl, target, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + requireToken(accessToken),
          'content-type': 'application/json',
        },
        body: JSON.stringify({raw: encodeBase64Url(message)}),
      }, timeoutMs);
      if (!response.ok) {
        throw Object.assign(new Error('provider request failed'), {
          category: safeProviderFailure(response.status),
        });
      }
      let payload;
      try { payload = await response.json(); } catch {
        throw Object.assign(new Error('provider response invalid'), {category: 'delivery-unknown'});
      }
      if (typeof payload?.id !== 'string' || !payload.id || payload.id.length > 300) {
        throw Object.assign(new Error('provider response invalid'), {category: 'delivery-unknown'});
      }
      return {messageId: payload.id};
    },
    async sendVerification(request) {
      validateDeliveryRequest({...request, managementToken: request.managementToken});
      if (!confirmationBase || typeof request.verificationToken !== 'string' || request.verificationToken.length < 32 ||
          !/^[^\s@\r\n]+@[^\s@\r\n]+\.[^\s@\r\n]+$/.test(request.destination)) {
        throw Object.assign(new Error('invalid verification request'), {category: 'invalid-request'});
      }
      const confirm = verificationUrl(confirmationBase, request.verificationToken);
      const unsubscribe = verificationUrl(unsubscribeBase, request.managementToken);
      const message = [
        `From: AM Investments <${from}>`, `To: ${request.destination}`,
        'Subject: Confirm your AM Investments property alerts', 'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=UTF-8', `List-Unsubscribe: <${unsubscribe}>`,
        'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
        `X-AM-Delivery-Key: ${request.idempotencyKey}`, '',
        `Confirm your property alerts: ${confirm}\r\n\r\nUnsubscribe: ${unsubscribe}`,
      ].join('\r\n');
      const response = await providerFetch(fetchImpl, target, {
        method: 'POST',
        headers: {authorization: 'Bearer ' + requireToken(await accessTokenProvider()),
          'content-type': 'application/json'},
        body: JSON.stringify({raw: encodeBase64Url(message)}),
      }, timeoutMs);
      if (!response.ok) throw Object.assign(new Error('provider request failed'), {
        category: safeProviderFailure(response.status),
      });
      let payload;
      try { payload = await response.json(); } catch {
        throw Object.assign(new Error('provider response invalid'), {category: 'delivery-unknown'});
      }
      if (typeof payload?.id !== 'string' || !payload.id || payload.id.length > 300) {
        throw Object.assign(new Error('provider response invalid'), {category: 'delivery-unknown'});
      }
      return {messageId: payload.id};
    },
  };
}
