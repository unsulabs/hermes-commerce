-- The original drawer uses the business UUID, including on existing installations.
CREATE TABLE cash_registers (
 business_id uuid NOT NULL REFERENCES businesses, id uuid NOT NULL,
 name text NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 80), location_id uuid,
 PRIMARY KEY(business_id,id),
 FOREIGN KEY(business_id,location_id) REFERENCES locations(business_id,id)
);
CREATE UNIQUE INDEX register_name ON cash_registers(business_id,lower(name));
INSERT INTO cash_registers SELECT id,id,'Principal',NULL FROM businesses;
CREATE FUNCTION seed_cash_register() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO cash_registers VALUES(NEW.id,NEW.id,'Principal',NULL);
 RETURN NEW;
END $$;
CREATE TRIGGER seed_cash_register AFTER INSERT ON businesses FOR EACH ROW EXECUTE FUNCTION seed_cash_register();

CREATE TABLE register_assignments (
 business_id uuid NOT NULL,user_id uuid NOT NULL,register_id uuid NOT NULL,
 membership_version integer NOT NULL,
 PRIMARY KEY(business_id,user_id),
 FOREIGN KEY(business_id,user_id) REFERENCES memberships,
 FOREIGN KEY(business_id,register_id) REFERENCES cash_registers
);
-- With a single drawer, retain the original shared administrator / cashier access.
-- Additional drawers require an explicit assignment, invalidated by membership changes.
CREATE VIEW register_access AS
 SELECT m.business_id,m.user_id,m.role,
   CASE WHEN multi.enabled THEN a.register_id ELSE m.business_id END register_id,
   multi.enabled AS multiple
 FROM memberships m CROSS JOIN LATERAL
 (SELECT EXISTS(SELECT FROM cash_registers c WHERE c.business_id=m.business_id AND c.id<>m.business_id) enabled) multi
 LEFT JOIN register_assignments a ON a.business_id=m.business_id AND a.user_id=m.user_id
   AND a.membership_version=m.version WHERE m.active;

ALTER TABLE register_days ADD COLUMN register_id uuid;
UPDATE register_days SET register_id=business_id;
ALTER TABLE register_days ALTER COLUMN register_id SET NOT NULL,
 ADD FOREIGN KEY(business_id,register_id) REFERENCES cash_registers;
CREATE UNIQUE INDEX one_open_day_per_register ON register_days(business_id,register_id) WHERE closed_at IS NULL;
DROP INDEX one_register;

-- Keep a single active cashier until the administrator adds another drawer.
CREATE FUNCTION enforce_cashier_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.active AND NEW.role='cashier' THEN
   PERFORM 1 FROM businesses WHERE id=NEW.business_id FOR UPDATE;
   IF (SELECT count(*) FROM memberships WHERE business_id=NEW.business_id
       AND active AND role='cashier' AND user_id<>NEW.user_id)
       >= (SELECT count(*) FROM cash_registers WHERE business_id=NEW.business_id) THEN
     RAISE unique_violation USING MESSAGE='one_active_cashier', CONSTRAINT='one_active_cashier';
   END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER cashier_capacity BEFORE INSERT OR UPDATE OF active,role ON memberships
 FOR EACH ROW EXECUTE FUNCTION enforce_cashier_capacity();
DROP INDEX one_active_cashier;
