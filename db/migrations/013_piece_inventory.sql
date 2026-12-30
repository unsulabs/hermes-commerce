-- Ambient storage applies to dry goods sold by weight as well as counted units.
ALTER TABLE lots DROP CONSTRAINT lots_condition_check,
  ADD CHECK (condition IN ('ambient','fresh','chilled','frozen','unknown'));
ALTER TABLE stock_balances DROP CONSTRAINT stock_balances_current_condition_check,
  ADD CHECK (current_condition IN ('ambient','fresh','chilled','frozen','unknown'));
ALTER TABLE stock_count_lines DROP CONSTRAINT stock_count_lines_observed_condition_check,
  ADD CHECK (observed_condition IN ('ambient','fresh','chilled','frozen'));

-- Keep the purchase intact. A transfer creates a child at the destination,
-- without charging a second cost or adding a line to the supplier's note.
ALTER TABLE piece_lots
  ALTER COLUMN note_id DROP NOT NULL,
  ALTER COLUMN cost DROP NOT NULL,
  ADD COLUMN parent_id uuid,
  ADD COLUMN origin_operation_id uuid,
  ADD COLUMN current_condition text CHECK (current_condition IN ('ambient','fresh','chilled','frozen')),
  DROP CONSTRAINT piece_lots_condition_check,
  ADD CHECK (condition IN ('ambient','fresh','chilled','frozen')),
  DROP CONSTRAINT piece_lots_check,
  ADD CHECK (remaining BETWEEN 0 AND 1000000000),
  ADD CHECK ((note_id IS NOT NULL AND cost IS NOT NULL AND parent_id IS NULL AND origin_operation_id IS NULL)
          OR (note_id IS NULL AND cost IS NULL AND origin_operation_id IS NOT NULL)),
  ADD UNIQUE (business_id,product_id,id),
  ADD FOREIGN KEY (business_id,product_id,parent_id) REFERENCES piece_lots(business_id,product_id,id),
  ADD FOREIGN KEY (business_id,origin_operation_id) REFERENCES operations(business_id,operation_id)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE piece_entries DROP CONSTRAINT piece_entries_kind_check,
  ADD CHECK (kind IN ('purchase','opening','transfer_in','sale_correction') AND delta>0
          OR kind IN ('sale','waste','gift','transfer_out') AND delta<0
          OR kind='adjustment');

-- The opening receipt documents a zero even when there is no physical lot.
CREATE UNIQUE INDEX piece_opening_once ON operations (business_id,(result->>'productId'))
  WHERE command_type='piece.opening';
CREATE UNIQUE INDEX piece_adjust_once ON operations (business_id,(result->>'countId'))
  WHERE command_type='piece.adjust';
CREATE UNIQUE INDEX piece_reference_once ON operations (business_id,command_type,(result->>'referenceKey'))
  WHERE command_type IN ('piece.count','piece.move');

CREATE VIEW piece_stock_status AS
  SELECT p.business_id,p.id AS product_id,
    CASE WHEN sum(l.remaining) IS NOT NULL THEN sum(l.remaining)
         WHEN EXISTS (SELECT FROM operations o WHERE o.business_id=p.business_id
             AND o.command_type='piece.opening' AND o.result->>'productId'=p.id::text)
         THEN 0 END AS pieces
  FROM products p LEFT JOIN piece_lots l ON (l.business_id,l.product_id)=(p.business_id,p.id)
  WHERE p.sale_unit='piece' GROUP BY p.business_id,p.id;

CREATE VIEW piece_stock_detail AS
  SELECT l.business_id,l.id,l.product_id,l.location_id,l.remaining AS pieces,l.version,
    coalesce(l.current_condition,l.condition) AS condition,l.recorded_at,l.parent_id,
    p.name,x.name AS location,coalesce(n.reference,o.result->>'reference') AS reference
  FROM piece_lots l JOIN products p ON (p.business_id,p.id)=(l.business_id,l.product_id)
  JOIN locations x ON (x.business_id,x.id)=(l.business_id,l.location_id)
  LEFT JOIN payable_notes n ON (n.business_id,n.id)=(l.business_id,l.note_id)
  LEFT JOIN operations o ON (o.business_id,o.operation_id)=(l.business_id,l.origin_operation_id);
