CREATE TABLE recipes (
 business_id uuid NOT NULL REFERENCES businesses(id), id uuid NOT NULL,
 name text NOT NULL, name_key text NOT NULL, version integer NOT NULL CHECK(version>0),
 PRIMARY KEY(business_id,id), UNIQUE(business_id,name_key)
);
CREATE TABLE recipe_versions (
 business_id uuid NOT NULL, recipe_id uuid NOT NULL, version integer NOT NULL CHECK(version>0),
 name text NOT NULL, instructions text NOT NULL, reason text NOT NULL,
 output_source_id uuid NOT NULL, output_grams grams_amount NOT NULL CHECK(output_grams>0),
 output_source_name text NOT NULL, operation_id uuid NOT NULL, actor_id uuid NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(business_id,recipe_id,version), UNIQUE(business_id,operation_id),
 FOREIGN KEY(business_id,recipe_id) REFERENCES recipes(business_id,id),
 FOREIGN KEY(business_id,output_source_id) REFERENCES stock_sources(business_id,id),
 FOREIGN KEY(business_id,operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id)
);
CREATE TABLE recipe_ingredients (
 business_id uuid NOT NULL, recipe_id uuid NOT NULL, version integer NOT NULL,
 source_id uuid NOT NULL, grams grams_amount NOT NULL CHECK(grams>0), source_name text NOT NULL,
 PRIMARY KEY(business_id,recipe_id,version,source_id),
 FOREIGN KEY(business_id,recipe_id,version) REFERENCES recipe_versions(business_id,recipe_id,version),
 FOREIGN KEY(business_id,source_id) REFERENCES stock_sources(business_id,id)
);
CREATE TABLE transformation_recipes (
 business_id uuid NOT NULL, transformation_id uuid NOT NULL, recipe_id uuid NOT NULL, recipe_version integer NOT NULL,
 PRIMARY KEY(business_id,transformation_id),
 FOREIGN KEY(business_id,transformation_id) REFERENCES transformations(business_id,id),
 FOREIGN KEY(business_id,recipe_id,recipe_version) REFERENCES recipe_versions(business_id,recipe_id,version)
);
CREATE TRIGGER immutable_recipe_versions BEFORE UPDATE OR DELETE ON recipe_versions FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_recipe_ingredients BEFORE UPDATE OR DELETE ON recipe_ingredients FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_transformation_recipes BEFORE UPDATE OR DELETE ON transformation_recipes FOR EACH ROW EXECUTE FUNCTION immutable_record();
