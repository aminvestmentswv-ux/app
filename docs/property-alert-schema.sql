-- Documentation copy of the production private-schema migration.
-- Canonical migration: supabase/migrations/20261130141000_property_alert_email_sms_private.sql
-- Destination plaintext and raw verification/management tokens must never be stored.

-- Private consented email/SMS alert storage.
-- Applied to AM Property Watch on 2026-11-30. Delivery remains disabled by default.

begin;

create schema if not exists property_watch;

alter table property_watch.settings
  add column if not exists email_sms_delivery_enabled boolean not null default false;

insert into property_watch.settings (id, delivery_enabled, email_sms_delivery_enabled)
values (true, false, false)
on conflict (id) do update set email_sms_delivery_enabled = false;

create table property_watch.property_alert_subscriptions (
  id uuid primary key,
  channel text not null check (channel in ('email', 'sms')),
  scope text not null check (scope in ('all', 'property')),
  property_id text,
  statuses text[] not null check (cardinality(statuses) > 0 and statuses <@ array['available', 'coming-soon']::text[]),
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
  check ((scope = 'property' and property_id is not null and length(property_id) > 0) or (scope = 'all' and property_id is null)),
  check ((status = 'pending' and verified_at is null and verification_token_hash is not null)
    or (status = 'active' and verified_at is not null and unsubscribed_at is null)
    or (status = 'unsubscribed' and unsubscribed_at is not null))
);

create unique index property_alert_subscription_identity
  on property_watch.property_alert_subscriptions
  (channel, destination_hash, scope, coalesce(property_id, ''), statuses);

create table property_watch.property_alert_consent_events (
  id uuid primary key,
  subscription_id uuid not null references property_watch.property_alert_subscriptions(id),
  action text not null check (action in ('requested', 'verified', 'unsubscribed', 'sms-stop', 'verification-expired')),
  occurred_at timestamptz not null,
  consent_version text,
  consent_text text,
  source text not null,
  source_ip_hash text,
  user_agent_hash text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index property_alert_consent_events_subscription
  on property_watch.property_alert_consent_events (subscription_id, occurred_at desc);

create table property_watch.property_alert_provider_events (
  event_id text primary key,
  channel text not null check (channel in ('email', 'sms')),
  event_type text not null,
  received_at timestamptz not null,
  payload_hash text not null,
  processed_at timestamptz,
  created_at timestamptz not null default now()
);

create table property_watch.property_alert_verification_outbox (
  id uuid primary key,
  subscription_id uuid not null references property_watch.property_alert_subscriptions(id),
  idempotency_key text not null unique,
  channel text not null check (channel in ('email', 'sms')),
  state text not null check (state in ('queued', 'claimed', 'sent', 'failed', 'cancelled')),
  attempt_count integer not null default 0 check (attempt_count between 0 and 8),
  available_at timestamptz not null default now(),
  claimed_at timestamptz,
  sent_at timestamptz,
  provider_message_id text,
  last_error_category text,
  payload_ciphertext bytea not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index property_alert_verification_queue
  on property_watch.property_alert_verification_outbox (state, available_at)
  where state in ('queued', 'failed');
create index property_alert_verification_subscription
  on property_watch.property_alert_verification_outbox (subscription_id);

create table property_watch.property_alert_publications (
  publication_id text primary key,
  verified_at timestamptz not null,
  source_url text not null,
  inventory_hash text not null unique,
  properties jsonb not null,
  baseline_only boolean not null default false,
  created_at timestamptz not null default now(),
  check (jsonb_typeof(properties) = 'array')
);
create unique index property_alert_single_baseline
  on property_watch.property_alert_publications (baseline_only) where baseline_only;

create table property_watch.property_alert_listing_events (
  id text primary key,
  publication_id text not null references property_watch.property_alert_publications(publication_id),
  property_id text not null,
  address text not null,
  from_status text,
  to_status text not null check (to_status in ('available', 'coming-soon')),
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (publication_id, property_id, to_status)
);

create table property_watch.property_alert_deliveries (
  id uuid primary key,
  idempotency_key text not null unique,
  subscription_id uuid not null references property_watch.property_alert_subscriptions(id),
  listing_event_id text not null references property_watch.property_alert_listing_events(id),
  channel text not null check (channel in ('email', 'sms')),
  state text not null check (state in ('queued', 'claimed', 'sent', 'failed', 'manual-review', 'cancelled-unsubscribed')),
  attempt_count integer not null default 0 check (attempt_count between 0 and 8),
  available_at timestamptz not null default now(),
  claimed_at timestamptz,
  sent_at timestamptz,
  provider_message_id text,
  last_error_category text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (subscription_id, listing_event_id, channel)
);
create index property_alert_delivery_queue
  on property_watch.property_alert_deliveries (state, available_at)
  where state in ('queued', 'failed');
create index property_alert_delivery_listing_event
  on property_watch.property_alert_deliveries (listing_event_id);

revoke all on
  property_watch.property_alert_subscriptions,
  property_watch.property_alert_consent_events,
  property_watch.property_alert_provider_events,
  property_watch.property_alert_verification_outbox,
  property_watch.property_alert_publications,
  property_watch.property_alert_listing_events,
  property_watch.property_alert_deliveries
from public, anon, authenticated;

grant usage on schema property_watch to property_watch_runtime;
grant select, insert, update on property_watch.property_alert_subscriptions to property_watch_runtime;
grant select, insert on property_watch.property_alert_consent_events to property_watch_runtime;
grant select, insert, update on property_watch.property_alert_provider_events to property_watch_runtime;
grant select, insert, update on property_watch.property_alert_verification_outbox to property_watch_runtime;
grant select, insert on property_watch.property_alert_publications to property_watch_runtime;
grant select, insert on property_watch.property_alert_listing_events to property_watch_runtime;
grant select, insert, update on property_watch.property_alert_deliveries to property_watch_runtime;

alter table property_watch.property_alert_subscriptions enable row level security;
alter table property_watch.property_alert_subscriptions force row level security;
alter table property_watch.property_alert_consent_events enable row level security;
alter table property_watch.property_alert_consent_events force row level security;
alter table property_watch.property_alert_provider_events enable row level security;
alter table property_watch.property_alert_provider_events force row level security;
alter table property_watch.property_alert_verification_outbox enable row level security;
alter table property_watch.property_alert_verification_outbox force row level security;
alter table property_watch.property_alert_publications enable row level security;
alter table property_watch.property_alert_publications force row level security;
alter table property_watch.property_alert_listing_events enable row level security;
alter table property_watch.property_alert_listing_events force row level security;
alter table property_watch.property_alert_deliveries enable row level security;
alter table property_watch.property_alert_deliveries force row level security;

create policy runtime_property_alert_subscriptions on property_watch.property_alert_subscriptions
  to property_watch_runtime using (true) with check (true);
create policy runtime_property_alert_consent_events on property_watch.property_alert_consent_events
  to property_watch_runtime using (true) with check (true);
create policy runtime_property_alert_provider_events on property_watch.property_alert_provider_events
  to property_watch_runtime using (true) with check (true);
create policy runtime_property_alert_verification_outbox on property_watch.property_alert_verification_outbox
  to property_watch_runtime using (true) with check (true);
create policy runtime_property_alert_publications on property_watch.property_alert_publications
  to property_watch_runtime using (true) with check (true);
create policy runtime_property_alert_listing_events on property_watch.property_alert_listing_events
  to property_watch_runtime using (true) with check (true);
create policy runtime_property_alert_deliveries on property_watch.property_alert_deliveries
  to property_watch_runtime using (true) with check (true);

commit;
