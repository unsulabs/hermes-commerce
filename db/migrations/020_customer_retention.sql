ALTER TABLE hc_customers ADD COLUMN retention_until date,
  ADD COLUMN retired_at timestamptz,
  ADD CHECK(reminder IS NULL OR retention_until IS NULL OR reminder<=retention_until),
  ADD CHECK(retired_at IS NULL OR (NOT consent AND contact='' AND reminder IS NULL));
CREATE INDEX hc_expiring_customers ON hc_customers(business_id,retention_until)
  WHERE retired_at IS NULL AND retention_until IS NOT NULL;
CREATE INDEX hc_private_drafts ON hc_drafts(business_id,(lower(body->'payload'->>'id')))
  WHERE body->>'type' IN ('customer.save','customer.link');

-- No runtime permission to rewrite general command bodies or delete arbitrary links.
CREATE FUNCTION hc_retire_customer() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog AS $$
BEGIN
  IF NOT NEW.consent THEN
    DELETE FROM public.hc_customer_sales WHERE business_id=NEW.business_id AND customer_id=NEW.id;
    UPDATE public.hc_drafts SET body=(body-'payload')||'{"retired":true}'::jsonb,
      summary='Ficha retirada',expires_at=least(expires_at,clock_timestamp())
    WHERE business_id=NEW.business_id AND body->>'type' IN ('customer.save','customer.link')
      AND lower(body->'payload'->>'id')=NEW.id::text;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION hc_retire_customer() FROM PUBLIC;
CREATE TRIGGER hc_retire_customer AFTER UPDATE OF consent,retired_at ON hc_customers
  FOR EACH ROW EXECUTE FUNCTION hc_retire_customer();
-- Purge historical links hidden by the previous version as well.
UPDATE hc_customers SET consent=false WHERE NOT consent;

CREATE FUNCTION hc_expire_crm_drafts(shop uuid) RETURNS void LANGUAGE sql SECURITY DEFINER
SET search_path=pg_catalog AS $$
  UPDATE public.hc_drafts SET body=(body-'payload')||'{"retired":true}'::jsonb,
    summary='Borrador de cliente vencido'
  WHERE business_id=shop AND body->>'type' IN ('customer.save','customer.link')
    AND expires_at<=clock_timestamp() AND body?'payload'
$$;
REVOKE ALL ON FUNCTION hc_expire_crm_drafts(uuid) FROM PUBLIC;
