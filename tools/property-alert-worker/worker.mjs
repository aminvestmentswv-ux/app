import pg from 'pg';

import {createPropertyAlertApi} from '../../src/propertyAlertApi.mjs';
import {createPropertyAlertCryptography} from '../../src/propertyAlertCryptography.mjs';
import {createPropertyAlertPostgresStore} from '../../src/propertyAlertPostgresStore.mjs';
import {
  createGmailAlertProvider,
  createGoogleOAuthAccessTokenProvider,
  createQuoSmsProvider,
  disabledProviders,
} from '../../src/propertyAlertProviders.mjs';
import {createPropertyAlertService} from '../../src/propertyAlertService.mjs';

let runtimePromise;

function enabled(value) { return value === 'true'; }

export async function createRuntime(env) {
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (typeof connectionString !== 'string' || !connectionString.startsWith('postgres')) {
    throw new Error('private database binding unavailable');
  }
  const cryptography = await createPropertyAlertCryptography({
    encryptionKeyBase64: env.ALERT_ENCRYPTION_KEY_B64,
    lookupPepper: env.ALERT_LOOKUP_PEPPER,
  });
  const pool = new pg.Pool({
    connectionString, ssl: false, max: 4, connectionTimeoutMillis: 8000,
    idleTimeoutMillis: 30_000, query_timeout: 8000,
    application_name: 'am-property-alert-worker',
  });
  const store = createPropertyAlertPostgresStore({pool, randomId: cryptography.randomId});
  const deliveryMode = env.ALERT_DELIVERY_MODE ?? 'disabled';
  let providers = disabledProviders();
  if (deliveryMode === 'production') {
    const confirmationBaseUrl = `${env.ALERT_PUBLIC_BASE_URL}/v1/subscriptions/confirm`;
    const unsubscribeBaseUrl = `${env.ALERT_PUBLIC_BASE_URL}/v1/subscriptions/unsubscribe`;
    const accessTokenProvider = createGoogleOAuthAccessTokenProvider({
      clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET,
      refreshToken: env.GOOGLE_REFRESH_TOKEN,
    });
    providers = {
      sms: createQuoSmsProvider({apiKey: env.QUO_API_KEY, from: 'PNAVg2GQY7',
        confirmationBaseUrl}),
      email: createGmailAlertProvider({accessTokenProvider,
        from: 'aminvestmentswv@gmail.com', confirmationBaseUrl, unsubscribeBaseUrl}),
    };
  }
  const service = createPropertyAlertService({
    store, cryptography, providers,
    deliveryGates: {
      mode: deliveryMode,
      baselineVerified: enabled(env.ALERT_BASELINE_VERIFIED),
      storageVerified: enabled(env.ALERT_STORAGE_VERIFIED),
      optOutWebhookVerified: enabled(env.ALERT_OPTOUT_VERIFIED),
      providerVerified: enabled(env.ALERT_PROVIDERS_VERIFIED),
      targetedTestAuthorized: enabled(env.ALERT_TARGETED_TEST_AUTHORIZED),
    },
  });
  return {
    api: createPropertyAlertApi({
      service, allowedOrigin: 'https://app.aminvestmentswv.com',
      allowedCarrotOrigin: ['https://aminvestmentswv.com', 'https://www.aminvestmentswv.com'],
      smsWebhookSecret: env.QUO_WEBHOOK_KEY,
      emailWebhookSecret: env.EMAIL_WEBHOOK_SECRET,
      inventoryWebhookSecret: env.ALERT_INVENTORY_WEBHOOK_SECRET,
    }),
    service,
  };
}

async function runtime(env) {
  runtimePromise ??= createRuntime(env);
  return runtimePromise;
}

export default {
  async fetch(request, env) {
    try { return (await runtime(env)).api.fetch(request); }
    catch { return new Response('Property alerts are unavailable.', {
      status: 503, headers: {'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store'},
    }); }
  },
  async scheduled(_event, env, context) {
    context.waitUntil((async () => {
      try {
        const {service} = await runtime(env);
        await service.deliverVerifications(20);
        await service.deliverDue(20);
      } catch { /* fail closed; Worker observability records only the invocation failure */ }
    })());
  },
};
