CREATE TABLE document_readings (
 business_id uuid NOT NULL,
 document_id uuid NOT NULL,
 revision integer NOT NULL CHECK(revision>1),
 generation uuid NOT NULL,
 actor_id uuid NOT NULL,
 lease uuid NOT NULL,
 expires_at timestamptz NOT NULL,
 result jsonb,
 completed_at timestamptz,
 PRIMARY KEY(business_id,document_id,revision,generation),
 FOREIGN KEY(business_id,document_id) REFERENCES documents(business_id,id),
 FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id),
 CHECK ((result IS NULL)=(completed_at IS NULL))
);
CREATE FUNCTION keep_completed_reading() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.completed_at IS NOT NULL THEN RAISE EXCEPTION 'immutable reading'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER immutable_completed_reading BEFORE UPDATE ON document_readings FOR EACH ROW EXECUTE FUNCTION keep_completed_reading();
