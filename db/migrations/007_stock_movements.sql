ALTER TABLE stock_balances ADD COLUMN current_condition text CHECK(current_condition IN ('fresh','chilled','frozen','unknown'));
CREATE TABLE stock_counts (
 business_id uuid NOT NULL REFERENCES businesses(id),id uuid NOT NULL,reference text NOT NULL,reference_key text NOT NULL,
 observed_on date NOT NULL,reason text NOT NULL,evidence text NOT NULL,operation_id uuid NOT NULL,actor_id uuid NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(business_id,id),UNIQUE(business_id,reference_key),UNIQUE(business_id,operation_id),
 FOREIGN KEY(business_id,operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
);
CREATE TABLE stock_count_lines (
 business_id uuid NOT NULL,count_id uuid NOT NULL,lot_id uuid NOT NULL,location_id uuid NOT NULL,
 before_grams grams_amount,before_condition text NOT NULL,balance_version integer NOT NULL CHECK(balance_version>0),
 observed_grams grams_amount NOT NULL,observed_condition text NOT NULL CHECK(observed_condition IN ('fresh','chilled','frozen')),
 snapshot jsonb NOT NULL,PRIMARY KEY(business_id,count_id,lot_id,location_id),
 FOREIGN KEY(business_id,count_id) REFERENCES stock_counts(business_id,id),
 FOREIGN KEY(business_id,lot_id,location_id) REFERENCES stock_balances(business_id,lot_id,location_id)
);
CREATE TABLE stock_adjustments (
 business_id uuid NOT NULL,count_id uuid NOT NULL,reason text NOT NULL,evidence text NOT NULL,operation_id uuid NOT NULL,actor_id uuid NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(business_id,count_id),UNIQUE(business_id,operation_id),
 FOREIGN KEY(business_id,count_id) REFERENCES stock_counts(business_id,id),
 FOREIGN KEY(business_id,operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
);
CREATE TABLE stock_movements (
 business_id uuid NOT NULL REFERENCES businesses(id),id uuid NOT NULL,reference text NOT NULL,reference_key text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('gift','waste','transfer')),performed_on date NOT NULL,reason text NOT NULL,evidence text NOT NULL,
 lot_id uuid NOT NULL,location_id uuid NOT NULL,destination_id uuid,grams grams_amount NOT NULL CHECK(grams>0),snapshot jsonb NOT NULL,
 operation_id uuid NOT NULL,actor_id uuid NOT NULL,recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(business_id,id),UNIQUE(business_id,reference_key),UNIQUE(business_id,operation_id),
 CHECK((kind='transfer' AND destination_id IS NOT NULL AND destination_id<>location_id) OR (kind<>'transfer' AND destination_id IS NULL)),
 FOREIGN KEY(business_id,lot_id,location_id) REFERENCES stock_balances(business_id,lot_id,location_id),
 FOREIGN KEY(business_id,destination_id) REFERENCES locations(business_id,id),
 FOREIGN KEY(business_id,operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
);
CREATE TRIGGER immutable_stock_counts BEFORE UPDATE OR DELETE ON stock_counts FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_stock_count_lines BEFORE UPDATE OR DELETE ON stock_count_lines FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_stock_adjustments BEFORE UPDATE OR DELETE ON stock_adjustments FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_stock_movements BEFORE UPDATE OR DELETE ON stock_movements FOR EACH ROW EXECUTE FUNCTION immutable_record();
