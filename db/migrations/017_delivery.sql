CREATE TABLE hc_delivery (
 token_hash text NOT NULL REFERENCES hc_devices,
 cursor bigint NOT NULL REFERENCES hc_events,
 attempt integer NOT NULL CHECK(attempt BETWEEN 1 AND 5),
 lease uuid NOT NULL,
 retry_at timestamptz NOT NULL,
 acknowledged_at timestamptz,
 PRIMARY KEY(token_hash,cursor)
);
CREATE INDEX hc_events_by_generation ON hc_events(business_id,generation,cursor);
CREATE INDEX hc_drafts_pending ON hc_drafts(business_id,user_id,expires_at) WHERE used_at IS NULL;
