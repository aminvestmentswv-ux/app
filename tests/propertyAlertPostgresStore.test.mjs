import assert from 'node:assert/strict';
import test from 'node:test';

import {createPropertyAlertPostgresStore} from '../src/propertyAlertPostgresStore.mjs';

function scriptedPool(responses = []) {
  const queries = [];
  const client = {
    async query(sql, params) {
      queries.push({sql: String(sql).replace(/\s+/g, ' ').trim(), params});
      if (/^begin$|^commit$|^rollback$|^set local role property_watch_runtime$/.test(String(sql))) return {rows: []};
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next ?? {rows: []};
    },
    release() { queries.push({sql: 'release'}); },
  };
  return {queries, query: client.query.bind(client), connect: async () => client};
}

test('claims due deliveries atomically with skip-locked and bounded attempts', async () => {
  const pool = scriptedPool([{rows: [{
    idempotency_key: 'key-1', subscription_id: 'sub-1', listing_event_id: 'event-1',
    channel: 'sms', state: 'claimed', attempt_count: 1, property_id: 'bluebell',
    to_status: 'available', address: '5115 Bluebell Drive',
  }]}]);
  const store = createPropertyAlertPostgresStore({pool});
  assert.deepEqual(await store.claimDeliveries(500), [{
    key: 'key-1', subscriptionId: 'sub-1', eventId: 'event-1', channel: 'sms',
    propertyId: 'bluebell', status: 'available', address: '5115 Bluebell Drive',
    state: 'claimed', attemptCount: 1,
  }]);
  const claim = pool.queries.find(item => /skip locked/.test(item.sql));
  assert.ok(claim);
  assert.deepEqual(claim.params, [100]);
  assert.match(claim.sql, /attempt_count<8/);
  assert.deepEqual(pool.queries.slice(-2).map(item => item.sql), ['commit', 'release']);
  assert.ok(pool.queries.some(item => item.sql === 'set local role property_watch_runtime'));
});

test('transaction rolls back and releases on mutation failure', async () => {
  const pool = scriptedPool([new Error('write failed')]);
  const store = createPropertyAlertPostgresStore({pool});
  await assert.rejects(store.transaction(tx => tx.appendConsentEvent({
    subscriptionId: 'sub-1', action: 'requested', occurredAt: '2026-11-30T12:00:00Z',
    source: 'test',
  })), /write failed/);
  assert.deepEqual(pool.queries.map(item => item.sql).slice(-2), ['rollback', 'release']);
});

test('STOP cancellation covers queued, failed and claimed unsent deliveries', async () => {
  const pool = scriptedPool();
  const store = createPropertyAlertPostgresStore({pool});
  await store.transaction(tx => tx.cancelQueuedDeliveries('sub-1'));
  const update = pool.queries.find(item => /cancelled-unsubscribed/.test(item.sql));
  assert.match(update.sql, /state in \('queued','failed','claimed'\)/);
  assert.deepEqual(update.params, ['sub-1']);
});

test('one-property form address resolves only one exact latest-inventory match', async () => {
  const pool = scriptedPool([{rows: [{id: 'washington'}]}]);
  const store = createPropertyAlertPostgresStore({pool});
  assert.equal(await store.resolveVerifiedPropertyByAddress('2810 Washington Avenue'), 'washington');
  const lookup = pool.queries.find(item => /order by verified_at desc limit 1/.test(item.sql));
  assert.match(lookup.sql, /limit 2/);
  assert.match(lookup.sql, /coming-soon/);
});

test('every standalone query assumes the restricted runtime role transaction-locally', async () => {
  const pool = scriptedPool([{rows: [{present: false}]}]);
  const store = createPropertyAlertPostgresStore({pool});
  assert.equal(await store.hasPublicationBaseline(), false);
  assert.deepEqual(pool.queries.map(item => item.sql), [
    'begin', 'set local role property_watch_runtime',
    "select exists(select 1 from property_watch.property_alert_publications where baseline_only=true) as present",
    'commit', 'release',
  ]);
});
