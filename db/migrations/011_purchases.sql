CREATE TABLE suppliers (
 business_id uuid NOT NULL REFERENCES businesses(id),id uuid NOT NULL,
 name text NOT NULL,name_key text NOT NULL,version integer NOT NULL DEFAULT 1,
 PRIMARY KEY(business_id,id),UNIQUE(business_id,name_key)
);
CREATE TABLE payable_notes (
 business_id uuid NOT NULL,id uuid NOT NULL,supplier_id uuid NOT NULL,
 reference text NOT NULL,reference_key text NOT NULL,issued date NOT NULL,
 total cents_amount NOT NULL CHECK(total>0),opening boolean NOT NULL,
 signature text NOT NULL,exception text,document_id uuid,revision integer,
 PRIMARY KEY(business_id,id),UNIQUE(business_id,supplier_id,reference_key),UNIQUE(business_id,document_id),
 FOREIGN KEY(business_id,supplier_id) REFERENCES suppliers(business_id,id),
 FOREIGN KEY(business_id,document_id) REFERENCES documents(business_id,id),
 FOREIGN KEY(business_id,id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX supplier_opening ON payable_notes(business_id,supplier_id) WHERE opening;
CREATE TABLE purchase_lines (
 business_id uuid NOT NULL,note_id uuid NOT NULL,lot_id uuid NOT NULL,
 presentation text NOT NULL,species text NOT NULL,cost cents_amount NOT NULL CHECK(cost>0),
 PRIMARY KEY(business_id,lot_id),
 FOREIGN KEY(business_id,note_id) REFERENCES payable_notes(business_id,id),
 FOREIGN KEY(business_id,lot_id) REFERENCES lots(business_id,id)
);
CREATE TABLE supplier_payments (
 business_id uuid NOT NULL,id uuid NOT NULL,note_id uuid NOT NULL,
 method text NOT NULL CHECK(method IN ('cash','card','transfer')),
 amount cents_amount NOT NULL CHECK(amount>0),reference text NOT NULL,reference_key text NOT NULL,
 paid_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(business_id,id),UNIQUE(business_id,reference_key),
 FOREIGN KEY(business_id,note_id) REFERENCES payable_notes(business_id,id),
 FOREIGN KEY(business_id,id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE VIEW outstanding_notes AS SELECT n.*,n.total-COALESCE((SELECT sum(amount) FROM supplier_payments p WHERE p.business_id=n.business_id AND p.note_id=n.id),0) AS balance FROM payable_notes n;
