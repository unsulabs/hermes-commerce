GRANT SELECT ON hc_profiles,hc_devices,hc_drafts,hc_events TO :"runtime_role";
GRANT SELECT ON SEQUENCE hc_events_cursor_seq TO :"runtime_role";
GRANT UPDATE(profile,revision) ON hc_profiles TO :"runtime_role";
GRANT UPDATE(revoked_at) ON hc_devices TO :"runtime_role";
GRANT INSERT ON hc_devices TO :"runtime_role";
GRANT INSERT ON hc_events,hc_drafts TO :"runtime_role";
GRANT UPDATE(used_at) ON hc_drafts TO :"runtime_role";
GRANT UPDATE(id,token_hash,body,summary) ON hc_drafts TO :"runtime_role";
GRANT SELECT,INSERT ON hc_customers,hc_customer_sales TO :"runtime_role";
GRANT UPDATE(name,contact,consent,reminder,version) ON hc_customers TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE ON hc_delivery TO :"runtime_role";
GRANT SELECT,INSERT ON hc_onboarding,hc_preferences TO :"runtime_role";
GRANT UPDATE(retention_until,retired_at) ON hc_customers TO :"runtime_role";
-- Restore also applies this file after pg_restore --no-acl.
REVOKE ALL ON FUNCTION hc_expire_crm_drafts(uuid),hc_retire_customer() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hc_expire_crm_drafts(uuid) TO :"runtime_role";
GRANT SELECT,INSERT ON hc_daily_reports TO :"runtime_role";
