begin;

alter table property_watch.property_alert_verification_outbox
  drop constraint if exists property_alert_verification_outbox_state_check;
alter table property_watch.property_alert_verification_outbox
  add constraint property_alert_verification_outbox_state_check
  check (state in ('queued', 'claimed', 'sent', 'failed', 'manual-review', 'cancelled'));

commit;
