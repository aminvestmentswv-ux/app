const FORM_ID = '16';
const CONSENT_VALUE = 'Consent given for selected channel(s)';
const SCOPE_VALUES = new Map([
  ['All new listings', {scope: 'all', statuses: ['available', 'coming-soon']}],
  ['One Coming Soon property', {scope: 'property', statuses: ['coming-soon']}],
]);
const CHANNEL_VALUES = new Map([
  ['Email', ['email']],
  ['Text message', ['sms']],
  ['Email and text message', ['email', 'sms']],
]);

const CONSENT = Object.freeze({
  email: 'Send AM Investments property alerts to the email address I provided. I can unsubscribe at any time.',
  sms: 'Send recurring automated AM Investments property alerts to the mobile number I provided. Message and data rates may apply. Reply STOP to unsubscribe.',
});

function one(form, name, max = 2000) {
  const values = form.getAll(name);
  if (values.length !== 1 || typeof values[0] !== 'string' || values[0].length > max) {
    throw new Error('invalid native signup form');
  }
  return values[0].trim();
}

export async function parseCarrotPropertyAlertForm(body, {resolvePropertyByAddress} = {}) {
  const form = body instanceof URLSearchParams ? body : new URLSearchParams(body);
  const declaredIds = ['gform_submit', 'is_submit', 'form_id']
    .flatMap(name => form.has(name) ? [one(form, name, 8)] : []);
  if (declaredIds.length === 0 || declaredIds.some(value => value !== FORM_ID)) {
    throw new Error('wrong native form');
  }
  // Gravity Forms honeypot: acknowledge safely without storing or sending.
  if (form.has('input_8') && one(form, 'input_8', 200)) return {honeypot: true, requests: []};
  if (one(form, 'input_7.1', 100) !== CONSENT_VALUE) throw new Error('explicit consent is required');

  const scopeChoice = SCOPE_VALUES.get(one(form, 'input_2', 80));
  const channels = CHANNEL_VALUES.get(one(form, 'input_4', 80));
  if (!scopeChoice || !channels) throw new Error('invalid native signup selection');

  let propertyId = null;
  if (scopeChoice.scope === 'property') {
    const address = one(form, 'input_3', 500);
    if (!address || typeof resolvePropertyByAddress !== 'function') {
      throw new Error('coming-soon property is required');
    }
    propertyId = await resolvePropertyByAddress(address);
    if (!propertyId) throw new Error('property is not in the verified inventory');
  }

  const requests = channels.map(channel => ({
    channel,
    destination: one(form, channel === 'email' ? 'input_5' : 'input_6', 320),
    scope: scopeChoice.scope,
    ...(propertyId ? {propertyId} : {}),
    statuses: scopeChoice.statuses,
    consent: true,
    consentVersion: 'carrot-form-16-2026-11',
    consentText: CONSENT[channel],
  }));
  return {honeypot: false, requests};
}

export const CARROT_PROPERTY_ALERT_FORM_ID = FORM_ID;
