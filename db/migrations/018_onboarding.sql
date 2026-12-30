-- Each checkpoint preserves previous answers, affected decisions and who reviewed them.
CREATE TABLE hc_onboarding (
 business_id uuid NOT NULL, version integer NOT NULL CHECK(version>1),
 actor_id uuid NOT NULL, operation_id uuid NOT NULL,
 source text NOT NULL CHECK(source IN ('desktop','chat','mobile','template')),
 checkpoint jsonb NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(business_id,version), UNIQUE(business_id,operation_id),
 FOREIGN KEY(business_id,actor_id) REFERENCES memberships,
 FOREIGN KEY(business_id,operation_id) REFERENCES operations DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX hc_resume ON hc_onboarding(business_id,actor_id,version DESC);
CREATE TABLE hc_preferences (
 business_id uuid NOT NULL,user_id uuid NOT NULL,version integer NOT NULL CHECK(version>1),
 operation_id uuid NOT NULL,settings jsonb NOT NULL,recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(business_id,user_id,version), UNIQUE(business_id,operation_id),
 FOREIGN KEY(business_id,user_id) REFERENCES memberships,
 FOREIGN KEY(business_id,operation_id) REFERENCES operations DEFERRABLE INITIALLY DEFERRED
);
CREATE TRIGGER hc_onboarding_immutable BEFORE UPDATE OR DELETE ON hc_onboarding
 FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER hc_preferences_immutable BEFORE UPDATE OR DELETE ON hc_preferences
 FOR EACH ROW EXECUTE FUNCTION immutable_record();
