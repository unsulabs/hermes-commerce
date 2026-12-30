-- An archived receipt retains the original revisions and never opens a sale.
ALTER TABLE documents DROP CONSTRAINT documents_purpose_check,
  ADD COLUMN ticket_date date;
ALTER TABLE documents ADD CONSTRAINT documents_purpose_check CHECK (
  (purpose IN ('sale','purchase','voucher','transfer') AND ticket_date IS NULL)
  OR (purpose='archive' AND ticket_date IS NOT NULL
      AND ticket_date <= (created_at AT TIME ZONE 'America/Mexico_City')::date)
);
