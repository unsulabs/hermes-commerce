CREATE TABLE transformations (
 business_id uuid NOT NULL REFERENCES businesses(id), id uuid NOT NULL,
 operation_id uuid NOT NULL, reference text NOT NULL, reference_key text NOT NULL,
 performed_on date NOT NULL, reason text NOT NULL,
 input_grams bigint NOT NULL CHECK(input_grams>0), output_grams bigint NOT NULL CHECK(output_grams>0),
 loss_grams grams_amount NOT NULL, loss_reason text NOT NULL,
 actor_id uuid NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(business_id,id), UNIQUE(business_id,operation_id), UNIQUE(business_id,reference_key),
 CHECK(input_grams=output_grams+loss_grams), CHECK(loss_grams=0 OR length(trim(loss_reason))>0),
 FOREIGN KEY(business_id,operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
);
CREATE TABLE transformation_inputs (
 business_id uuid NOT NULL, transformation_id uuid NOT NULL, lot_id uuid NOT NULL,location_id uuid NOT NULL,
 grams grams_amount NOT NULL CHECK(grams>0), snapshot jsonb NOT NULL,
 PRIMARY KEY(business_id,transformation_id,lot_id,location_id),
 FOREIGN KEY(business_id,transformation_id) REFERENCES transformations(business_id,id),
 FOREIGN KEY(business_id,lot_id,location_id) REFERENCES stock_balances(business_id,lot_id,location_id)
);
CREATE TABLE transformation_outputs (
 business_id uuid NOT NULL,transformation_id uuid NOT NULL,lot_id uuid NOT NULL,location_id uuid NOT NULL,
 grams grams_amount NOT NULL CHECK(grams>0),snapshot jsonb NOT NULL,
 PRIMARY KEY(business_id,transformation_id,lot_id),
 FOREIGN KEY(business_id,transformation_id) REFERENCES transformations(business_id,id),
 FOREIGN KEY(business_id,lot_id,location_id) REFERENCES stock_balances(business_id,lot_id,location_id)
);
CREATE TRIGGER immutable_transformations BEFORE UPDATE OR DELETE ON transformations FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_transformation_inputs BEFORE UPDATE OR DELETE ON transformation_inputs FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_transformation_outputs BEFORE UPDATE OR DELETE ON transformation_outputs FOR EACH ROW EXECUTE FUNCTION immutable_record();
