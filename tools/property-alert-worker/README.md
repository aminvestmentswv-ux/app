# Property alert Worker (not deployed)

Startable Cloudflare Worker entrypoint for the private consented email/SMS alert
backend. It uses the existing `HYPERDRIVE` binding and the restricted database
role. Delivery is disabled unless both the database setting and every runtime
gate are explicitly enabled.

Required enrollment secrets: `ALERT_ENCRYPTION_KEY_B64` (32 random bytes,
base64) and `ALERT_LOOKUP_PEPPER` (at least 32 random characters).

Provider activation additionally requires `QUO_API_KEY`, `QUO_WEBHOOK_KEY`
(the `whsec_...` key returned by a newly API-created Quo webhook),
`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, and
`EMAIL_WEBHOOK_SECRET`. Set `ALERT_PUBLIC_BASE_URL` to the credential-free HTTPS
Worker origin. `ALERT_INVENTORY_WEBHOOK_SECRET` signs the verified-publication
handoff from the existing inventory workflow; the route accepts only the canonical
public inventory URL and derives transitions against the last private baseline.

Do not enable production delivery merely because credentials exist. The runtime
and database delivery switches default off; the verification gates document the
separate controlled-test approvals still required.

Build with `npm ci && npm run build`. A Worker deployment must use the reviewed
compatibility date and Node.js compatibility flag required by `pg`; this draft
does not create or change a deployment.
