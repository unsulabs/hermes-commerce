-- Existing prices and weights remain unchanged. A counted lot never enters a mass balance.
ALTER TABLE products ADD COLUMN sale_unit text NOT NULL DEFAULT 'kg' CHECK (sale_unit IN ('kg','piece')),
  ADD COLUMN price_cents_per_piece bigint CHECK (price_cents_per_piece BETWEEN 1 AND 1000000000000),
  ADD CHECK ((sale_unit='kg' AND price_cents_per_piece IS NULL) OR (sale_unit='piece' AND price_cents_per_kg IS NULL));
ALTER TABLE product_prices ADD COLUMN sale_unit text NOT NULL DEFAULT 'kg' CHECK (sale_unit IN ('kg','piece'));
CREATE TABLE piece_lots (
  business_id uuid NOT NULL, id uuid NOT NULL, product_id uuid NOT NULL, note_id uuid NOT NULL,
  location_id uuid NOT NULL, received integer NOT NULL CHECK(received BETWEEN 1 AND 1000000000),
  remaining integer NOT NULL CHECK(remaining BETWEEN 0 AND received),
  cost cents_amount NOT NULL CHECK(cost>0), version integer NOT NULL DEFAULT 1,
  condition text NOT NULL CHECK(condition IN ('fresh','chilled','frozen')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(business_id,id),
  FOREIGN KEY(business_id,product_id) REFERENCES products(business_id,id),
  FOREIGN KEY(business_id,location_id) REFERENCES locations(business_id,id),
  FOREIGN KEY(business_id,note_id) REFERENCES payable_notes(business_id,id)
);
CREATE INDEX piece_product ON piece_lots(business_id,product_id);
CREATE TABLE piece_entries (
  business_id uuid NOT NULL, operation_id uuid NOT NULL, lot_id uuid NOT NULL,
  line_number integer NOT NULL, delta integer NOT NULL CHECK(delta<>0),
  kind text NOT NULL CHECK(kind IN ('purchase','sale','sale_correction')),
  PRIMARY KEY(business_id,operation_id,lot_id,line_number),
  FOREIGN KEY(business_id,operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(business_id,lot_id) REFERENCES piece_lots(business_id,id)
);
CREATE TRIGGER immutable_piece_entries BEFORE UPDATE OR DELETE ON piece_entries FOR EACH ROW EXECUTE FUNCTION immutable_record();
