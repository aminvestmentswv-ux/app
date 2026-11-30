-- Private PostgreSQL schema for consented AM Investments email/SMS alerts.
-- Never apply to a public database or commit destination plaintext.
-- Application-layer encryption must be active before storing destination_ciphertext.

begin;

create table if not exists property_alert_subscriptions (
  id uuid primary key,
  channel text not null check (channel in ('email', 'sms')),
  scope text not null check (scope in ('all', 'property')),
  property_id text,
  statuses text[] not null check (
    cardinality(statuses) > 0
    and statuses <@ array['available', 'coming-soon']::text[]
  ),
  destination_hash text not null,
  destination_ciphertext bytea not null,
  verification_token_hash text unique,
  verification_token_ciphertext bytea,
  management_token_hash text not null unique,
  management_token_ciphertext bytea not null,
  status text not null check (status in ('pending', 'active', 'unsubscribed')),
  consent_version text not null,
  consent_text text not null,
  consented_at timestamptz not null,
  verified_at timestamptz,
  unsubscribed_at timestamptz,
  unsubscribe_reason text,
  unsubscribe_source text,
  source text not null,
  source_ip_hash text,
  user_agent_hash text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (scope = 'property' and property_id is not null and length(property_id) > 0)
    or (scope = 'all' and property_id is null)
  ),
  check (
    (status = 'pending' and verified_at is null and verification_token_hash is not null)
    or (status = 'active' and verified_at is not null and unsubscribed_at is null)
    or (status = 'unsubscribed' and unsubscribed_at is not null)
  )
);

create unique index if not exists property_alert_subscription_identity
  on property_alert_subscriptions (
    channel,
    destination_hash,
    scope,
    coalesce(property_id, ''),
    statuses
  );

create table if not exists property_alert_consent_events (
  id uuid primary key,
  subscription_id uuid not null references property_alert_subscriptions(id),
  action text not null check (
    action in ('requested', 'verified', 'unsubscribed', 'sms-stop', 'verification-expired')
  ),
  occurred_at timestamptz not null,
  consent_version text,
  consent_text text,
  source text not null,
  source_ip_hash text,
  user_agent_hash text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists property_alert_consent_events_subscription
  on property_alert_consent_events (subscription_id, occurred_at desc);

create table if not exists property_alert_provider_events (
  event_id text primary key,
  channel text not null check (channel in ('email', 'sms')),
  event_type text not null,
  received_at timestamptz not null,
  payload_hash text not null,
  processed_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists property_alert_verification_outbox (
  id uuid primary key,
  subscription_id uuid not null references property_alert_subscriptions(id),
  idempotency_key text not null unique,
  channel text not null check (channel in ('email', 'sms')),
  state text not null check (state in ('queued', 'claimed', 'sent', 'failed', 'cancelled')),
  attempt_count integer not null default 0 check (attempt_count >= 0 and attempt_count <= 8),
  available_at timestamptz not null default now(),
  claimed_at timestamptz,
  sent_at timestamptz,
  provider_message_id text,
  last_error_category text,
  payload_ciphertext bytea not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);


create table if not exists property_alert_publications (
  publication_id text primary key,
  verified_at timestamptz not null,
  source_url text not null,
  inventory_hash text not null unique,
  properties jsonb not null,
  created_at timestamptz not null default now(),
  check (jsonb_typeof(properties) = 'array')
);

create table if not exists property_alert_listing_events (
  id text primary key,
  publication_id text not null references property_alert_publications(publication_id),
  property_id text not null,
  address text not null,
  from_status text,
  to_status text not null check (to_status in ('available', 'coming-soon')),
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (publication_id, property_id, to_status)
);

create table if not exists property_alert_deliveries (
  id uuid primary key,
  idempotency_key text not null unique,
  subscription_id uuid not null references property_alert_subscriptions(id),
  listing_event_id text not null references property_alert_listing_events(id),
  channel text not null check (channel in ('email', 'sms')),
  state text not null check (
    state in ('queued', 'claimed', 'sent', 'failed', 'cancelled-unsubscribed')
  ),
  attempt_count integer not null default 0 check (attempt_count >= 0 and attempt_count <= 8),
  available_at timestamptz not null default now(),
  claimed_at timestamptz,
  sent_at timestamptz,
  provider_message_id text,
  last_error_category text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (subscription_id, listing_event_id, channel)
);

create index if not exists property_alert_delivery_queue
  on property_alert_deliveries (state, available_at)
  where state in ('queued', 'failed');

-- Before any delivery claim, the worker must re-read the subscription and cancel
-- rows whose subscription is no longer active. Provider webhooks and management
-- links must record the opt-out before returning success.

commit;
