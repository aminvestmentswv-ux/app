# Consented per-property and all-listing email/SMS alerts — draft

This draft adds the domain model, private PostgreSQL schema, and regression tests
for email/SMS property alerts. It does **not** deploy an enrollment API, connect a
provider, unpause OneSignal, or send any message.

## Supported behavior

- Channel: email or US SMS.
- Scope: all verified new listing events or one exact property ID.
- Status topics: Available and/or Coming Soon.
- Explicit versioned consent text is required.
- New subscriptions remain pending until the destination is verified.
- An active subscription requires a recorded verification timestamp.
- Email management links and SMS STOP-family keywords unsubscribe immediately.
- SMS START/UNSTOP does not silently restore consent; the visitor must complete a
  fresh explicit subscription flow.
- Events are created only from a publication that the existing workflow has
  already verified. New properties and transitions into Available or Coming Soon
  are eligible; unchanged listings and ordinary price/photo/text edits are not.
- Per-subscription, per-event, per-channel idempotency keys prevent duplicate
  outbox rows.
- Delivery fails closed until every production gate is true.

## Files

- `src/propertyAlertBackend.mjs`: validation, consent lifecycle, verified
  transition derivation, matching, idempotent outbox planning, and delivery gate.
- `docs/property-alert-schema.sql`: private subscriber/consent/publication/event
  and delivery-outbox schema. Destinations are ciphertext; only deterministic
  hashes are used for lookup and uniqueness.
- `tests/propertyAlertBackend.test.mjs`: consent, normalization, verification,
  per-property/all-listing matching, STOP/unsubscribe, transition, deduplication,
  and fail-closed delivery tests.

The root `npm test` command already runs `tests/*.test.mjs`, so this test file
is included without changing the package scripts.

## Existing infrastructure assessment

### Safe to reuse

- The verified GitHub Actions hourly inventory import and Pages publication.
- The published `properties.json` inventory after existing health, image, startup,
  and native-inventory checks pass.
- Status semantics and stable property IDs from the current importer.
- The existing notification-state pattern and deterministic idempotency approach.
- The custom app domain and property deep links.

### Not safe or sufficient for email/SMS

- OneSignal settings are scoped to web push. They do not authorize or configure
  email or SMS, and the OneSignal sender remains intentionally hard-paused.
- Connected Quo and Gmail tools are Work-account connectors, not credentials
  available inside GitHub Actions or a Cloudflare Worker.
- The private Cloudflare watch shell is staging-only and has no public enrollment
  route. Its latest database readiness probe failed during connection setup.
- The existing `WATCH_DB_PASSWORD` belongs to the restricted readiness setup.
  Do not broaden or reuse that role for subscriber writes. Create a least-privilege
  runtime role after connectivity is fixed.
- No ChatGPT Automation currently owns a subscriber watch/send workflow.


## November 30 environment diagnosis

The connected Supabase account exposes project `AM Property Watch`
(`dhjgxsphgdmqxiibkiqx`), but its platform status is `INACTIVE`. That explains
the private Worker readiness probe closing during database connection setup. The
project must be restored before the schema can be applied or a private runtime
connection can be verified. Restoring may resume project compute/billing and is
an owner decision.

Existing Actions evidence establishes that the OneSignal app configuration and
its push-only credential are present, and the Cloudflare staging workflow had
enough configuration to reach the database TLS connection attempt. It does not
establish a usable subscriber write role. Repository/source search found no Quo,
SendGrid, Resend, Mailgun, Gmail, generic email-provider, or SMS-provider runtime
configuration. Secret values were not read.

## Required private backend before deployment

A separate, non-Pages service must implement these operations around the domain
module and schema:

1. **Request subscription**
   - Accept only the production buyer-app origin.
   - Apply rate limits and abuse controls.
   - Validate the exact property ID against the latest verified public inventory.
   - Normalize the destination.
   - Hash the normalized destination with a private pepper.
   - Encrypt the destination with an application data key.
   - Generate independent one-time verification and management tokens, storing
     hashes only.
   - Write the pending subscription and immutable requested-consent event.
   - Queue, but do not directly send, a verification message.

2. **Confirm destination**
   - Consume a single-use, short-lived verification token.
   - Record `verified_at` and an immutable verified-consent event.
   - Never activate an expired, reused, or mismatched token.

3. **Unsubscribe**
   - Email: one-click management token with a confirmation landing page.
   - SMS: provider webhook with verified signature and STOP-family handling.
   - Record the opt-out before acknowledging success.
   - Cancel queued/claimed-but-unsent rows for that subscription.
   - Make repeated opt-outs idempotent.

4. **Process verified publication**
   - Run only after the existing publication and public-inventory checks succeed.
   - Compare the new verified snapshot with the last processed verified snapshot.
   - Insert listing events and delivery rows in one transaction.
   - Advance the publication baseline only after the transaction commits.
   - A failed/partial import must never create an alert event.

5. **Deliver outbox**
   - Claim rows with bounded concurrency and row locking.
   - Re-read active consent immediately before every provider call.
   - Use the deterministic idempotency key at the provider when supported.
   - Store only a provider message ID and safe error category.
   - Use bounded retry/backoff; permanent failures stop retrying.
   - Never log destinations, tokens, message bodies, provider response bodies, or
     private subscriber records.

## Secrets and configuration still required

Use private runtime secret storage, never source files, GitHub Pages, workflow
logs, or public variables.

- Private database connection for a new least-privilege write role.
- Destination encryption key.
- Destination lookup pepper.
- Token hashing/management secret.
- Exact allowed origin and canonical confirmation/unsubscribe URLs.
- Quo server/API credential and verified inbound webhook signature secret **or**
  another selected transactional SMS provider.
- Selected transactional email provider credential and verified webhook secret.
- Channel-specific sender identities.
- Delivery mode, defaulting to `disabled`.

Do not add provider credentials until the selected provider's server API,
signature verification, idempotency behavior, STOP/unsubscribe callbacks, limits,
and data-processing terms are reviewed. Do not infer consent from Quo contacts,
Gmail contacts, website form leads, OneSignal subscriptions, or existing push
preferences.

## Activation gates

All must be independently true before any provider call:

1. Fresh verified no-send inventory baseline.
2. Private storage connection and least-privilege write/read checks pass.
3. Destination encryption and key rotation/recovery procedure verified.
4. Email unsubscribe and SMS STOP webhooks tested end to end.
5. Provider credentials verified with read-only/no-send checks where possible.
6. Privacy disclosure and exact consent text approved.
7. A single internal/controlled recipient and exact test message authorized.
8. Delivery mode changed through a reviewed deployment, not by merely adding a
   credential.

Push, email, and SMS are separate consent channels. Consent to one never implies
consent to another.
