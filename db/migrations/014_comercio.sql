CREATE TABLE hc_profiles (
 business_id uuid PRIMARY KEY REFERENCES businesses(id),
 instance text UNIQUE NOT NULL,
 profile jsonb NOT NULL,
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0)
);
CREATE TABLE hc_devices (
 token_hash text PRIMARY KEY CHECK(length(token_hash)=64),
 business_id uuid NOT NULL REFERENCES hc_profiles,
 user_id uuid NOT NULL,
 generation uuid NOT NULL,
 revoked_at timestamptz,
 FOREIGN KEY (business_id,user_id) REFERENCES memberships
);
CREATE TABLE hc_drafts (
 id uuid PRIMARY KEY, business_id uuid NOT NULL, user_id uuid NOT NULL,
 operation_id uuid NOT NULL, generation uuid NOT NULL, token_hash text NOT NULL REFERENCES hc_devices,
 body jsonb NOT NULL, summary text NOT NULL,
 expires_at timestamptz NOT NULL DEFAULT (now()+interval '10 minutes'),
 used_at timestamptz,
 UNIQUE (business_id,operation_id),
 FOREIGN KEY (business_id,user_id) REFERENCES memberships
);
CREATE TABLE hc_events (
 cursor bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 business_id uuid NOT NULL, operation_id uuid NOT NULL, generation uuid NOT NULL,
 actor_id uuid NOT NULL, kind text NOT NULL,
 UNIQUE(business_id,operation_id),
 FOREIGN KEY(business_id,operation_id) REFERENCES operations
);
CREATE TRIGGER hc_immutable BEFORE UPDATE OR DELETE ON hc_events FOR EACH ROW EXECUTE FUNCTION immutable_record();
