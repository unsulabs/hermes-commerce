CREATE TABLE stock_sources (
 business_id uuid NOT NULL REFERENCES businesses(id), id uuid NOT NULL,
 name text NOT NULL, name_key text NOT NULL, unit text NOT NULL DEFAULT 'g' CHECK(unit='g'),
 version integer NOT NULL DEFAULT 1, opening_documented boolean NOT NULL DEFAULT false,
 PRIMARY KEY(business_id,id), UNIQUE(business_id,name_key)
);
CREATE TABLE locations (
 business_id uuid NOT NULL REFERENCES businesses(id),id uuid NOT NULL,name text NOT NULL,name_key text NOT NULL,
 PRIMARY KEY(business_id,id),UNIQUE(business_id,name_key)
);
ALTER TABLE products ADD COLUMN binding_version integer NOT NULL DEFAULT 1;
CREATE TABLE product_source_bindings (
 business_id uuid NOT NULL,product_id uuid NOT NULL,source_id uuid NOT NULL,
 PRIMARY KEY(business_id,product_id,source_id),
 FOREIGN KEY(business_id,product_id) REFERENCES products(business_id,id),
 FOREIGN KEY(business_id,source_id) REFERENCES stock_sources(business_id,id)
);
CREATE TABLE inventory_openings (
 business_id uuid NOT NULL,source_id uuid NOT NULL,operation_id uuid NOT NULL,
 reference text NOT NULL,observed_on date NOT NULL,reason text NOT NULL,actor_id uuid NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(business_id,source_id),
 FOREIGN KEY(business_id,source_id) REFERENCES stock_sources(business_id,id),
 FOREIGN KEY(business_id,operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
);
CREATE TABLE lots (
 business_id uuid NOT NULL,id uuid NOT NULL,source_id uuid NOT NULL,reference text NOT NULL,reference_key text NOT NULL,
 condition text NOT NULL CHECK(condition IN ('fresh','chilled','frozen','unknown')),
 received_grams grams_amount,origin text NOT NULL CHECK(origin IN ('opening','purchase','production')),
 origin_operation_id uuid NOT NULL,recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(business_id,id),UNIQUE(business_id,source_id,reference_key),
 FOREIGN KEY(business_id,source_id) REFERENCES stock_sources(business_id,id),
 FOREIGN KEY(business_id,origin_operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE stock_balances (
 business_id uuid NOT NULL,lot_id uuid NOT NULL,location_id uuid NOT NULL,grams grams_amount,version integer NOT NULL DEFAULT 1 CHECK(version>0),
 PRIMARY KEY(business_id,lot_id,location_id),
 FOREIGN KEY(business_id,lot_id) REFERENCES lots(business_id,id),
 FOREIGN KEY(business_id,location_id) REFERENCES locations(business_id,id)
);
CREATE TABLE inventory_entries (
 business_id uuid NOT NULL,id uuid NOT NULL,operation_id uuid NOT NULL,lot_id uuid NOT NULL,location_id uuid NOT NULL,
 kind text NOT NULL,delta_grams bigint CHECK(delta_grams BETWEEN -1000000000 AND 1000000000),
 reason text NOT NULL,recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(business_id,id),
 FOREIGN KEY(business_id,lot_id,location_id) REFERENCES stock_balances(business_id,lot_id,location_id),
 FOREIGN KEY(business_id,operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TRIGGER immutable_inventory_openings BEFORE UPDATE OR DELETE ON inventory_openings FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_inventory_entries BEFORE UPDATE OR DELETE ON inventory_entries FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_lots BEFORE UPDATE OR DELETE ON lots FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE VIEW inventory_source_totals AS
 SELECT s.business_id,s.id,s.name,s.version,s.opening_documented,
 COALESCE(sum(b.grams),0)::text AS known_grams,
 CASE WHEN NOT s.opening_documented OR count(*) FILTER(WHERE b.grams IS NULL)>0 THEN NULL ELSE COALESCE(sum(b.grams),0)::text END AS total_grams
 FROM stock_sources s LEFT JOIN lots l ON (l.business_id,l.source_id)=(s.business_id,s.id)
 LEFT JOIN stock_balances b ON (b.business_id,b.lot_id)=(l.business_id,l.id)
 GROUP BY s.business_id,s.id;
