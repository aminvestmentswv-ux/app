# Private database readiness probe

Not the watch enrollment API. No notification sender. HTTP always returns 503.

## Supported database transport

The probe uses a temporary Cloudflare Hyperdrive binding. Direct workerd STARTTLS
to the Supabase Supavisor pooler is intentionally unsupported here: the socket
opens and TLS is requested, but the origin closes before PostgreSQL authentication.
Hyperdrive is Cloudflare's documented Supabase path and owns the verified
TLS connection to the database; the Worker uses the binding-local connection
string with client SSL disabled.

One-time setup:

1. Create a Hyperdrive configuration named `am-property-watch-staging` using the
   Supabase **Direct connection**, not its transaction pooler:
   - host `db.dhjgxsphgdmqxiibkiqx.supabase.co`
   - port `5432`
   - database `postgres`
   - user `property_watch_runtime`
   - the restricted role password
   - PostgreSQL SSL mode `require`
2. Add repository Actions variable `CLOUDFLARE_WATCH_HYPERDRIVE_ID` containing
   only the returned configuration ID. It is an identifier, not a credential.
3. The GitHub Actions API token needs individual-Worker Editor plus account
   Hyperdrive Read to attach the existing configuration. Hyperdrive creation is
   a separate owner action requiring account Hyperdrive Write; do not keep that
   broader permission on the readiness token.
4. Rerun the readiness workflow. The temporary probe version receives the binding;
   rollback restores the disabled shell without it.

The dated probe connects only through `env.HYPERDRIVE.connectionString` and runs
sequential queries inside a READ ONLY transaction. It verifies the restricted
role, locked schema/settings/auth access, and paused delivery. Only fixed
pass/fail markers are logged. Neither errors, SQL results, tail data nor
credentials are printed.

The Actions harness verifies private URL flags before and after deployment. A
temporary dated Cron trigger waits 20 minutes for propagation, then is removed.
The original disabled shell is restored and an independent always-run cleanup
checks schedules, tails and shell metadata. Never rerun while another operator
edits staging. This is a connection/privilege check only; it cannot enroll a
subscriber or send a notification.
