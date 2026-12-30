CREATE TABLE register_days (
 business_id uuid NOT NULL REFERENCES businesses(id), id uuid NOT NULL,
 opened_at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz,
 opening cents_amount NOT NULL, reconciliation jsonb,
 PRIMARY KEY(business_id,id)
);
CREATE UNIQUE INDEX one_register ON register_days(business_id) WHERE closed_at IS NULL;
CREATE TABLE checkout_drafts (
 business_id uuid NOT NULL REFERENCES businesses(id), id uuid NOT NULL, fingerprint text NOT NULL,
 original jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(business_id,id), UNIQUE(business_id,fingerprint)
);
CREATE TABLE checkout_sales (
 business_id uuid NOT NULL, id uuid NOT NULL, day_id uuid NOT NULL, draft_id uuid NOT NULL,
 signature text NOT NULL, lines jsonb NOT NULL, total cents_amount NOT NULL CHECK(total>0),
 received cents_amount NOT NULL, change_due cents_amount NOT NULL, recorded_at timestamptz DEFAULT now(),
 PRIMARY KEY(business_id,id), UNIQUE(business_id,draft_id), UNIQUE(business_id,day_id,signature),
 FOREIGN KEY(business_id,draft_id) REFERENCES checkout_drafts(business_id,id),
 FOREIGN KEY(business_id,day_id) REFERENCES register_days(business_id,id),
 FOREIGN KEY(business_id,id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE checkout_payments (
 business_id uuid NOT NULL, sale_id uuid NOT NULL, method text NOT NULL CHECK(method IN ('cash','card','transfer')),
 amount cents_amount NOT NULL CHECK(amount>0), PRIMARY KEY(business_id,sale_id,method),
 FOREIGN KEY(business_id,sale_id) REFERENCES checkout_sales(business_id,id)
);
CREATE TABLE register_entries (
 business_id uuid NOT NULL, operation_id uuid NOT NULL, day_id uuid NOT NULL,
 delta bigint NOT NULL CHECK(delta<>0), reason text NOT NULL, PRIMARY KEY(business_id,operation_id),
 FOREIGN KEY(business_id,day_id) REFERENCES register_days(business_id,id),
 FOREIGN KEY(business_id,operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TRIGGER immutable_checkout_sales BEFORE UPDATE OR DELETE ON checkout_sales FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_checkout_payments BEFORE UPDATE OR DELETE ON checkout_payments FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_register_entries BEFORE UPDATE OR DELETE ON register_entries FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_checkout_drafts BEFORE UPDATE OR DELETE ON checkout_drafts FOR EACH ROW EXECUTE FUNCTION immutable_record();
