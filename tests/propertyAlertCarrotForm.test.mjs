import assert from 'node:assert/strict';
import test from 'node:test';

import {parseCarrotPropertyAlertForm} from '../src/propertyAlertCarrotForm.mjs';

function form(values = {}) {
  return new URLSearchParams({
    is_submit: '16',
    gform_submit: '16',
    input_2: 'All new listings',
    input_3: '',
    input_4: 'Email',
    input_5: 'Buyer@Example.com',
    input_6: '',
    'input_7.1': 'Consent given for selected channel(s)',
    input_8: '',
    ...values,
  });
}

test('maps only native Carrot form 16 fields to an all-listings email request', async () => {
  const input = form({utm_source: 'must-not-be-retained', gtm_payload: 'ignored'});
  const result = await parseCarrotPropertyAlertForm(input);
  assert.equal(result.honeypot, false);
  assert.equal(result.requests.length, 1);
  assert.deepEqual(result.requests[0], {
    channel: 'email', destination: 'Buyer@Example.com', scope: 'all',
    statuses: ['available', 'coming-soon'], consent: true,
    consentVersion: 'carrot-form-16-2026-11',
    consentText: 'Send AM Investments property alerts to the email address I provided. I can unsubscribe at any time.',
  });
  assert.doesNotMatch(JSON.stringify(result), /utm|gtm/);
});

test('maps both channels and resolves one named coming-soon property', async () => {
  const seen = [];
  const result = await parseCarrotPropertyAlertForm(form({
    input_2: 'One Coming Soon property',
    input_3: '2810 Washington Avenue, St. Albans, WV',
    input_4: 'Email and text message',
    input_6: '(304) 555-0100',
  }), {resolvePropertyByAddress: async address => { seen.push(address); return 'washington'; }});
  assert.deepEqual(seen, ['2810 Washington Avenue, St. Albans, WV']);
  assert.deepEqual(result.requests.map(item => [item.channel, item.propertyId, item.statuses]), [
    ['email', 'washington', ['coming-soon']],
    ['sms', 'washington', ['coming-soon']],
  ]);
});

test('rejects the investor form, missing consent and unknown properties; honeypot stores nothing', async () => {
  await assert.rejects(parseCarrotPropertyAlertForm(form({is_submit: '17', gform_submit: '17'})), /wrong/);
  await assert.rejects(parseCarrotPropertyAlertForm(form({'input_7.1': ''})), /consent/);
  await assert.rejects(parseCarrotPropertyAlertForm(form({
    input_2: 'One Coming Soon property', input_3: 'Unknown',
  }), {resolvePropertyByAddress: async () => null}), /verified inventory/);
  assert.deepEqual(await parseCarrotPropertyAlertForm(form({input_8: 'spam'})), {
    honeypot: true, requests: [],
  });
});
