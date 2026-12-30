CREATE TABLE database_identity (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  purpose text NOT NULL CHECK (purpose IN ('production','development','test','demo')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE DOMAIN cents_amount AS bigint CHECK (VALUE >= 0 AND VALUE <= 1000000000000);
CREATE DOMAIN grams_amount AS bigint CHECK (VALUE >= 0 AND VALUE <= 1000000000);
CREATE TABLE businesses (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  timezone text NOT NULL DEFAULT 'America/Mexico_City' CHECK (timezone = 'America/Mexico_City'),
  currency text NOT NULL DEFAULT 'MXN' CHECK (currency = 'MXN'),
  recovery_generation uuid NOT NULL,
  recovery_state text NOT NULL DEFAULT 'ready' CHECK (recovery_state IN ('ready','review_required')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE users (
  id uuid PRIMARY KEY,
  issuer text NOT NULL,
  subject text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  UNIQUE (issuer,subject)
);
CREATE TABLE memberships (
  business_id uuid NOT NULL REFERENCES businesses(id),
  user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL CHECK (role IN ('admin','cashier')),
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (business_id,user_id)
);
CREATE UNIQUE INDEX one_active_cashier ON memberships(business_id) WHERE active AND role='cashier';
CREATE TABLE operations (
  business_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  recovery_generation uuid NOT NULL,
  command_type text NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  result jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (business_id,operation_id),
  FOREIGN KEY (business_id,actor_id) REFERENCES memberships(business_id,user_id)
);
CREATE TABLE audit_events (
  id uuid PRIMARY KEY,
  business_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  event_type text NOT NULL,
  details jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (business_id,operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (business_id,actor_id) REFERENCES memberships(business_id,user_id)
);
CREATE TABLE outbox_events (
  id uuid PRIMARY KEY,
  business_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  FOREIGN KEY (business_id,operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE recovery_reviews (
  business_id uuid NOT NULL REFERENCES businesses(id),
  generation uuid NOT NULL,
  previous_generation uuid NOT NULL,
  incident_reference text NOT NULL CHECK (length(incident_reference) BETWEEN 1 AND 500),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reviewed_by uuid,
  reviewed_at timestamptz,
  reconciliation_reference text,
  PRIMARY KEY (business_id,generation),
  FOREIGN KEY (business_id,reviewed_by) REFERENCES memberships(business_id,user_id),
  CHECK ((reviewed_by IS NULL AND reviewed_at IS NULL AND reconciliation_reference IS NULL) OR
    (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND length(reconciliation_reference) BETWEEN 1 AND 500))
);
CREATE TABLE import_batches (
  business_id uuid NOT NULL,
  id uuid NOT NULL,
  operation_id uuid NOT NULL,
  source_system text NOT NULL,
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (business_id,id),
  UNIQUE (business_id,source_system,source_hash),
  FOREIGN KEY (business_id,operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE import_mappings (
  business_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  entity_type text NOT NULL,
  legacy_id text NOT NULL,
  source_system text NOT NULL,
  target_id uuid NOT NULL,
  PRIMARY KEY (business_id,source_system,entity_type,legacy_id),
  FOREIGN KEY (business_id,batch_id) REFERENCES import_batches(business_id,id)
);
CREATE FUNCTION immutable_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Append-only record' USING ERRCODE='55000'; END;
$$;
CREATE TRIGGER immutable_operations BEFORE UPDATE OR DELETE ON operations FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_audit BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_import_batches BEFORE UPDATE OR DELETE ON import_batches FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_import_mappings BEFORE UPDATE OR DELETE ON import_mappings FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_database_identity BEFORE UPDATE OR DELETE ON database_identity FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE FUNCTION guard_recovery_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.reviewed_at IS NOT NULL OR
     (NEW.business_id,NEW.generation,NEW.previous_generation,NEW.incident_reference,NEW.started_at)
     IS DISTINCT FROM
     (OLD.business_id,OLD.generation,OLD.previous_generation,OLD.incident_reference,OLD.started_at)
  THEN RAISE EXCEPTION 'Recovery review immutable' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER immutable_recovery_identity BEFORE UPDATE ON recovery_reviews FOR EACH ROW EXECUTE FUNCTION guard_recovery_review();
CREATE TRIGGER no_delete_recovery_review BEFORE DELETE ON recovery_reviews FOR EACH ROW EXECUTE FUNCTION immutable_record();
