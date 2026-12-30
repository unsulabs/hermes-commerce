CREATE TABLE hc_customers (
 business_id uuid NOT NULL REFERENCES hc_profiles, id uuid NOT NULL,
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
 contact text NOT NULL CHECK(length(contact)<=160),
 consent boolean NOT NULL, reminder date,
 version integer NOT NULL DEFAULT 1 CHECK(version>0),
 PRIMARY KEY(business_id,id),
 CHECK(consent OR (contact='' AND reminder IS NULL))
);
CREATE TABLE hc_customer_sales (
 business_id uuid NOT NULL, customer_id uuid NOT NULL, sale_id uuid NOT NULL,
 PRIMARY KEY(business_id,sale_id),
 FOREIGN KEY (business_id,customer_id) REFERENCES hc_customers,
 FOREIGN KEY (business_id,sale_id) REFERENCES checkout_sales(business_id,id)
);
