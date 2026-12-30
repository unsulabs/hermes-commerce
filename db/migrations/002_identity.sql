ALTER TABLE users ADD COLUMN email text;
ALTER TABLE users ADD COLUMN display_name text;
ALTER TABLE memberships ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK(version>0);
CREATE TABLE auth_challenges (
 id uuid PRIMARY KEY,
 business_id uuid NOT NULL REFERENCES businesses(id),
 recovery_generation uuid NOT NULL,
 platform text NOT NULL CHECK(platform IN ('web','android')),
 nonce_hash text NOT NULL,
 proof_hash text NOT NULL,
 expires_at timestamptz NOT NULL,
 consumed_at timestamptz
);
CREATE TABLE sessions (
 id uuid PRIMARY KEY,
 business_id uuid NOT NULL,
 user_id uuid NOT NULL,
 platform text NOT NULL CHECK(platform IN ('web','android')),
 recovery_generation uuid NOT NULL,
 token_hash text NOT NULL UNIQUE,
 expires_at timestamptz NOT NULL,
 absolute_expires_at timestamptz NOT NULL,
 revoked_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(business_id,user_id) REFERENCES memberships(business_id,user_id)
);
CREATE INDEX sessions_member ON sessions(business_id,user_id);
CREATE TABLE refresh_tokens (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES sessions(id),
 token_hash text NOT NULL UNIQUE,
 expires_at timestamptz NOT NULL,
 used_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE access_requests (
 business_id uuid NOT NULL REFERENCES businesses(id),
 user_id uuid NOT NULL REFERENCES users(id),
 version integer NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(),
 resolved_at timestamptz,
 PRIMARY KEY(business_id,user_id)
);
CREATE TABLE auth_events (
 id uuid PRIMARY KEY,
 business_id uuid NOT NULL REFERENCES businesses(id),
 user_id uuid REFERENCES users(id),
 event_type text NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER immutable_auth_events BEFORE UPDATE OR DELETE ON auth_events FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE FUNCTION revoke_member_sessions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.role IS DISTINCT FROM NEW.role OR OLD.active IS DISTINCT FROM NEW.active THEN
  UPDATE sessions SET revoked_at=clock_timestamp() WHERE business_id=NEW.business_id AND user_id=NEW.user_id AND revoked_at IS NULL;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER revoke_on_membership_change AFTER UPDATE ON memberships FOR EACH ROW EXECUTE FUNCTION revoke_member_sessions();
