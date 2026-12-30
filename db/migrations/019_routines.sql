CREATE TABLE hc_daily_reports (
  business_id uuid NOT NULL REFERENCES hc_profiles,
  generation uuid NOT NULL,
  business_date date NOT NULL,
  version integer NOT NULL CHECK (version>1),
  summary jsonb NOT NULL CHECK(jsonb_typeof(summary)='object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (business_id,generation,business_date)
);
CREATE TRIGGER hc_reports_immutable BEFORE UPDATE OR DELETE ON hc_daily_reports
FOR EACH ROW EXECUTE FUNCTION immutable_record();
