import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

const source = await readFile(new URL('../tools/property-alert-worker/worker.mjs', import.meta.url), 'utf8');

test('production Worker uses Hyperdrive and defaults delivery to disabled', () => {
  assert.match(source, /env\.HYPERDRIVE\?\.connectionString/);
  assert.match(source, /ssl: false/);
  assert.match(source, /ALERT_DELIVERY_MODE \?\? 'disabled'/);
  assert.doesNotMatch(source, /pooler\.supabase\.com|WATCH_DB_PASSWORD/);
});

test('scheduled sender invokes verification before listing outboxes and swallows no PII', () => {
  const verification = source.indexOf('deliverVerifications(20)');
  const listing = source.indexOf('deliverDue(20)');
  assert.ok(verification > 0 && listing > verification);
  assert.doesNotMatch(source, /console\.(log|error)|JSON\.stringify\(error/);
});
