const SCHEMA = 'property_watch';

function bytes(value) {
  if (value == null || value instanceof Uint8Array) return value;
  return new TextEncoder().encode(String(value));
}

function text(value) {
  if (value == null || typeof value === 'string') return value;
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  return String(value);
}

function subscription(row) {
  if (!row) return null;
  return {
    id: row.id, channel: row.channel, scope: row.scope, propertyId: row.property_id,
    statuses: row.statuses, destinationHash: row.destination_hash,
    destinationCiphertext: text(row.destination_ciphertext),
    verificationTokenHash: row.verification_token_hash,
    verificationTokenCiphertext: text(row.verification_token_ciphertext),
    managementTokenHash: row.management_token_hash,
    managementTokenCiphertext: text(row.management_token_ciphertext),
    status: row.status, consentVersion: row.consent_version, consentText: row.consent_text,
    consentedAt: new Date(row.consented_at).toISOString(),
    verifiedAt: row.verified_at ? new Date(row.verified_at).toISOString() : null,
    unsubscribedAt: row.unsubscribed_at ? new Date(row.unsubscribed_at).toISOString() : null,
    unsubscribeReason: row.unsubscribe_reason, unsubscribeSource: row.unsubscribe_source,
    source: row.source, sourceIpHash: row.source_ip_hash, userAgentHash: row.user_agent_hash,
  };
}

function delivery(row) {
  return {
    key: row.idempotency_key, subscriptionId: row.subscription_id,
    eventId: row.listing_event_id, channel: row.channel,
    propertyId: row.property_id, status: row.to_status, address: row.address,
    state: row.state, attemptCount: row.attempt_count,
  };
}

export function createPropertyAlertPostgresStore({pool, randomId = () => crypto.randomUUID()} = {}) {
  if (!pool?.query || !pool?.connect) throw new TypeError('PostgreSQL pool is required');

  async function inTransaction(callback) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role property_watch_runtime');
      const value = await callback(client);
      await client.query('commit');
      return value;
    } catch (error) {
      try { await client.query('rollback'); } catch { /* original error wins */ }
      throw error;
    } finally {
      client.release();
    }
  }

  const run = (sql, params = []) => inTransaction(client => client.query(sql, params));

  function transactionAdapter(client) {
    return {
      async replacePendingSubscription(item) {
        const existing = await client.query(`
          select * from ${SCHEMA}.property_alert_subscriptions
          where channel=$1 and destination_hash=$2 and scope=$3
            and coalesce(property_id,'')=coalesce($4,'') and statuses=$5::text[]
          for update`, [item.channel, item.destinationHash, item.scope, item.propertyId, item.statuses]);
        if (existing.rows.length > 1) throw new Error('subscription identity invariant failed');
        if (existing.rows[0]?.status === 'active') {
          return {...subscription(existing.rows[0]), verificationRequired: false};
        }
        const id = existing.rows[0]?.id ?? item.id;
        const result = await client.query(`
          insert into ${SCHEMA}.property_alert_subscriptions
            (id,channel,scope,property_id,statuses,destination_hash,destination_ciphertext,
             verification_token_hash,verification_token_ciphertext,management_token_hash,
             management_token_ciphertext,status,consent_version,consent_text,consented_at,
             verified_at,unsubscribed_at,unsubscribe_reason,unsubscribe_source,source,
             source_ip_hash,user_agent_hash,updated_at)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending',$12,$13,$14,
                  null,null,null,null,$15,$16,$17,now())
          on conflict (id) do update set
            destination_ciphertext=excluded.destination_ciphertext,
            verification_token_hash=excluded.verification_token_hash,
            verification_token_ciphertext=excluded.verification_token_ciphertext,
            management_token_hash=excluded.management_token_hash,
            management_token_ciphertext=excluded.management_token_ciphertext,
            status='pending',consent_version=excluded.consent_version,
            consent_text=excluded.consent_text,consented_at=excluded.consented_at,
            verified_at=null,unsubscribed_at=null,unsubscribe_reason=null,
            unsubscribe_source=null,source=excluded.source,
            source_ip_hash=excluded.source_ip_hash,user_agent_hash=excluded.user_agent_hash,
            updated_at=now()
          returning *`, [
          id, item.channel, item.scope, item.propertyId, item.statuses, item.destinationHash,
          bytes(item.destinationCiphertext), item.verificationTokenHash,
          bytes(item.verificationTokenCiphertext), item.managementTokenHash,
          bytes(item.managementTokenCiphertext), item.consentVersion, item.consentText,
          item.consentedAt, item.source, item.sourceIpHash, item.userAgentHash,
        ]);
        return {...subscription(result.rows[0]), verificationRequired: true};
      },

      async updateSubscription(item) {
        const result = await client.query(`
          update ${SCHEMA}.property_alert_subscriptions set
            status=$2,verification_token_hash=$3,verified_at=$4,unsubscribed_at=$5,
            unsubscribe_reason=$6,unsubscribe_source=$7,updated_at=now()
          where id=$1 returning *`, [item.id, item.status, item.verificationTokenHash,
          item.verifiedAt, item.unsubscribedAt, item.unsubscribeReason, item.unsubscribeSource]);
        if (result.rows.length !== 1) throw new Error('subscription not found');
        return subscription(result.rows[0]);
      },

      appendConsentEvent(item) {
        return client.query(`insert into ${SCHEMA}.property_alert_consent_events
          (id,subscription_id,action,occurred_at,consent_version,consent_text,source,
           source_ip_hash,user_agent_hash,metadata)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`, [randomId(), item.subscriptionId,
          item.action, item.occurredAt, item.consentVersion ?? null, item.consentText ?? null,
          item.source, item.sourceIpHash ?? null, item.userAgentHash ?? null,
          JSON.stringify(item.metadata ?? {})]);
      },

      enqueueVerification(item) {
        return client.query(`insert into ${SCHEMA}.property_alert_verification_outbox
          (id,subscription_id,idempotency_key,channel,state,payload_ciphertext)
          values ($1,$2,$3,$4,'queued',$5) on conflict (idempotency_key) do nothing`,
        [randomId(), item.subscriptionId, item.idempotencyKey, item.channel,
          bytes(item.payloadCiphertext)]);
      },

      cancelQueuedDeliveries(id) {
        return client.query(`update ${SCHEMA}.property_alert_deliveries
          set state='cancelled-unsubscribed',updated_at=now()
          where subscription_id=$1 and state in ('queued','failed','claimed')`, [id]);
      },

      cancelVerificationMessages(id) {
        return client.query(`update ${SCHEMA}.property_alert_verification_outbox
          set state='cancelled',updated_at=now()
          where subscription_id=$1 and state in ('queued','failed','claimed')`, [id]);
      },
    };
  }

  return {
    async ready() {
      const result = await run(`select
        to_regclass('${SCHEMA}.property_alert_subscriptions') is not null as schema_ready,
        exists(select 1 from ${SCHEMA}.settings where id=true) as settings_ready`);
      return result.rows[0]?.schema_ready === true && result.rows[0]?.settings_ready === true;
    },

    async deliveryEnabled() {
      const result = await run(`select email_sms_delivery_enabled as enabled
        from ${SCHEMA}.settings where id=true`);
      return result.rows[0]?.enabled === true;
    },

    transaction: callback => inTransaction(client => callback(transactionAdapter(client))),

    async isVerifiedProperty(id) {
      const result = await run(`with latest as (
          select properties from ${SCHEMA}.property_alert_publications order by verified_at desc limit 1
        ) select 1 from latest,jsonb_array_elements(properties) item where item->>'id'=$1 limit 1`, [id]);
      return result.rows.length === 1;
    },

    async resolveVerifiedPropertyByAddress(address) {
      const result = await run(`with latest as (
          select properties from ${SCHEMA}.property_alert_publications order by verified_at desc limit 1
        ) select item->>'id' as id from latest,jsonb_array_elements(properties) item
          where lower(trim(item->>'address'))=lower(trim($1))
            and lower(item->>'status')='coming-soon' limit 2`, [address]);
      return result.rows.length === 1 ? result.rows[0].id : null;
    },

    async findByVerificationTokenHash(hash) {
      const result = await run(`select * from ${SCHEMA}.property_alert_subscriptions
        where verification_token_hash=$1`, [hash]);
      return subscription(result.rows[0]);
    },
    async findByManagementTokenHash(hash) {
      const result = await run(`select * from ${SCHEMA}.property_alert_subscriptions
        where management_token_hash=$1`, [hash]);
      return subscription(result.rows[0]);
    },
    async findSubscriptionById(id) {
      const result = await run(`select * from ${SCHEMA}.property_alert_subscriptions where id=$1`, [id]);
      return subscription(result.rows[0]);
    },
    async findActiveByDestinationHash(channel, hash) {
      const result = await run(`select * from ${SCHEMA}.property_alert_subscriptions
        where channel=$1 and destination_hash=$2 and status='active' and unsubscribed_at is null`,
      [channel, hash]);
      return result.rows.map(subscription);
    },
    async listActiveSubscriptions() {
      const result = await run(`select * from ${SCHEMA}.property_alert_subscriptions
        where status='active' and verified_at is not null and unsubscribed_at is null`);
      return result.rows.map(subscription);
    },

    async recordProviderEventOnce(event) {
      const result = await run(`insert into ${SCHEMA}.property_alert_provider_events
        (event_id,channel,event_type,received_at,payload_hash,processed_at)
        values ($1,$2,$3,$4,$5,now()) on conflict (event_id) do nothing returning event_id`,
      [event.eventId, event.channel, event.eventType, event.receivedAt, event.payloadHash]);
      return result.rows.length === 1;
    },

    async hasPublicationBaseline() {
      const result = await run(`select exists(select 1 from ${SCHEMA}.property_alert_publications
        where baseline_only=true) as present`);
      return result.rows[0]?.present === true;
    },

    async latestVerifiedProperties() {
      const result = await run(`select properties from ${SCHEMA}.property_alert_publications
        order by verified_at desc limit 1`);
      return result.rows[0]?.properties ?? null;
    },

    saveVerifiedPublication(value) {
      return inTransaction(async client => {
        await client.query(`insert into ${SCHEMA}.property_alert_publications
          (publication_id,verified_at,source_url,inventory_hash,properties,baseline_only)
          values ($1,$2,$3,$4,$5::jsonb,$6)`, [value.publicationId, value.occurredAt,
          value.sourceUrl, value.inventoryHash, JSON.stringify(value.currentProperties),
          value.baselineOnly === true]);
        for (const event of value.events) {
          await client.query(`insert into ${SCHEMA}.property_alert_listing_events
            (id,publication_id,property_id,address,from_status,to_status,occurred_at)
            values ($1,$2,$3,$4,$5,$6,$7) on conflict (id) do nothing`, [event.id,
            event.publicationId, event.propertyId, event.address, event.fromStatus,
            event.toStatus, event.occurredAt]);
        }
        for (const item of value.deliveries) {
          await client.query(`insert into ${SCHEMA}.property_alert_deliveries
            (id,idempotency_key,subscription_id,listing_event_id,channel,state)
            values ($1,$2,$3,$4,$5,'queued') on conflict (idempotency_key) do nothing`,
          [randomId(), item.key, item.subscriptionId, item.eventId, item.channel]);
        }
        return value;
      });
    },

    claimDeliveries(limit = 25) {
      const bounded = Math.max(1, Math.min(100, Number(limit) || 25));
      return inTransaction(async client => {
        const result = await client.query(`with picked as (
            select id from ${SCHEMA}.property_alert_deliveries
            where state in ('queued','failed') and available_at<=now() and attempt_count<8
            order by available_at,id for update skip locked limit $1
          ), claimed as (
            update ${SCHEMA}.property_alert_deliveries d set state='claimed',
              claimed_at=now(),attempt_count=d.attempt_count+1,updated_at=now()
            from picked where d.id=picked.id returning d.*
          ) select claimed.*,e.property_id,e.to_status,e.address
            from claimed join ${SCHEMA}.property_alert_listing_events e
              on e.id=claimed.listing_event_id order by claimed.claimed_at,claimed.id`, [bounded]);
        return result.rows.map(delivery);
      });
    },

    claimVerifications(limit = 25) {
      const bounded = Math.max(1, Math.min(100, Number(limit) || 25));
      return inTransaction(async client => {
        const result = await client.query(`with picked as (
            select id from ${SCHEMA}.property_alert_verification_outbox
            where state in ('queued','failed') and available_at<=now() and attempt_count<8
            order by available_at,id for update skip locked limit $1
          ) update ${SCHEMA}.property_alert_verification_outbox v set state='claimed',
              claimed_at=now(),attempt_count=v.attempt_count+1,updated_at=now()
            from picked where v.id=picked.id returning v.*`, [bounded]);
        return result.rows.map(row => ({
          key: row.idempotency_key, subscriptionId: row.subscription_id,
          channel: row.channel, payloadCiphertext: text(row.payload_ciphertext),
          attemptCount: row.attempt_count,
        }));
      });
    },

    cancelDelivery(key, category) {
      return run(`update ${SCHEMA}.property_alert_deliveries set
        state='cancelled-unsubscribed',last_error_category=$2,updated_at=now()
        where idempotency_key=$1 and state='claimed'`, [key, category]);
    },
    markDeliverySent(key, messageId) {
      return run(`update ${SCHEMA}.property_alert_deliveries set state='sent',
        sent_at=now(),provider_message_id=$2,last_error_category=null,updated_at=now()
        where idempotency_key=$1 and state='claimed'`, [key, messageId]);
    },
    markDeliveryFailed(key, category) {
      return run(`update ${SCHEMA}.property_alert_deliveries set state='failed',
        available_at=now()+(least(3600,power(2,attempt_count)*30)*interval '1 second'),
        last_error_category=$2,updated_at=now() where idempotency_key=$1 and state='claimed'`,
      [key, category]);
    },
    markDeliveryUncertain(key) {
      return run(`update ${SCHEMA}.property_alert_deliveries set state='manual-review',
        last_error_category='delivery-unknown',updated_at=now()
        where idempotency_key=$1 and state='claimed'`, [key]);
    },
    markVerificationSent(key, messageId) {
      return run(`update ${SCHEMA}.property_alert_verification_outbox set state='sent',
        sent_at=now(),provider_message_id=$2,last_error_category=null,updated_at=now()
        where idempotency_key=$1 and state='claimed'`, [key, messageId]);
    },
    markVerificationFailed(key, category) {
      return run(`update ${SCHEMA}.property_alert_verification_outbox set state='failed',
        available_at=now()+(least(3600,power(2,attempt_count)*30)*interval '1 second'),
        last_error_category=$2,updated_at=now() where idempotency_key=$1 and state='claimed'`,
      [key, category]);
    },
    markVerificationUncertain(key) {
      return run(`update ${SCHEMA}.property_alert_verification_outbox set state='manual-review',
        last_error_category='delivery-unknown',updated_at=now()
        where idempotency_key=$1 and state='claimed'`, [key]);
    },
  };
}
