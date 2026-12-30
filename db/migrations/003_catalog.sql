CREATE TABLE catalog_groups (
 business_id uuid NOT NULL REFERENCES businesses(id), id uuid NOT NULL,
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 80), name_key text NOT NULL,
 version integer NOT NULL DEFAULT 1 CHECK(version>0),
 PRIMARY KEY(business_id,id), UNIQUE(business_id,name_key)
);
CREATE TABLE products (
 business_id uuid NOT NULL, id uuid NOT NULL, group_id uuid NOT NULL,
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 120), name_key text NOT NULL,
 price_cents_per_kg bigint CHECK(price_cents_per_kg>0 AND price_cents_per_kg<=1000000000000),
 active boolean NOT NULL DEFAULT true, version integer NOT NULL DEFAULT 1 CHECK(version>0),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(business_id,id), UNIQUE(business_id,group_id,name_key),
 FOREIGN KEY(business_id,group_id) REFERENCES catalog_groups(business_id,id)
);
CREATE TABLE product_aliases (
 business_id uuid NOT NULL, product_id uuid NOT NULL, alias text NOT NULL, alias_key text NOT NULL,
 PRIMARY KEY(business_id,product_id,alias_key),
 FOREIGN KEY(business_id,product_id) REFERENCES products(business_id,id)
);
CREATE INDEX product_alias_search ON product_aliases(business_id,alias_key);
CREATE TABLE product_prices (
 business_id uuid NOT NULL, id uuid NOT NULL, product_id uuid NOT NULL,
 product_version integer NOT NULL, amount_cents bigint CHECK(amount_cents>0 AND amount_cents<=1000000000000),
 operation_id uuid NOT NULL, actor_id uuid NOT NULL, reason text NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(business_id,id), UNIQUE(business_id,product_id,product_version),
 FOREIGN KEY(business_id,product_id) REFERENCES products(business_id,id),
 FOREIGN KEY(business_id,operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
);
CREATE TRIGGER immutable_product_prices BEFORE UPDATE OR DELETE ON product_prices FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TABLE catalog_candidates (
 business_id uuid NOT NULL REFERENCES businesses(id), id uuid NOT NULL,
 source_label text NOT NULL, source_hash text NOT NULL CHECK(source_hash ~ '^[0-9a-f]{64}$'), legacy_id text NOT NULL,
 name text NOT NULL, suggested_group text NOT NULL, price_cents_per_kg bigint,
 source_active boolean NOT NULL, notes text NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','skipped')),
 product_id uuid, version integer NOT NULL DEFAULT 1,
 PRIMARY KEY(business_id,id), UNIQUE(business_id,source_hash,legacy_id),
 FOREIGN KEY(business_id,product_id) REFERENCES products(business_id,id),
 CHECK(price_cents_per_kg IS NULL OR (price_cents_per_kg>0 AND price_cents_per_kg<=1000000000000))
);
