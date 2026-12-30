CREATE TABLE documents (
 business_id uuid NOT NULL REFERENCES businesses(id),id uuid NOT NULL,owner_id uuid NOT NULL,
 purpose text NOT NULL CHECK(purpose IN ('sale','purchase','voucher','transfer')),
 version integer NOT NULL DEFAULT 1 CHECK(version>0),state text NOT NULL DEFAULT 'open' CHECK(state IN ('open','discarded')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(business_id,id),
 FOREIGN KEY(business_id,owner_id) REFERENCES memberships(business_id,user_id)
);
CREATE TABLE document_images (
 business_id uuid NOT NULL,document_id uuid NOT NULL,id uuid NOT NULL,slot integer NOT NULL CHECK(slot BETWEEN 1 AND 5),
 revision integer NOT NULL CHECK(revision>1),sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
 mime text NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp')),
 bytes integer NOT NULL CHECK(bytes BETWEEN 1 AND 15728640),width integer NOT NULL,height integer NOT NULL,
 actor_id uuid NOT NULL,operation_id uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(business_id,id),UNIQUE(business_id,document_id,revision),
 FOREIGN KEY(business_id,document_id) REFERENCES documents(business_id,id),
 FOREIGN KEY(business_id,actor_id) REFERENCES memberships(business_id,user_id),
 FOREIGN KEY(business_id,operation_id) REFERENCES operations(business_id,operation_id) DEFERRABLE INITIALLY DEFERRED,
 CHECK(width>0 AND height>0 AND width::bigint*height<=40000000)
);
CREATE TRIGGER immutable_document_images BEFORE UPDATE OR DELETE ON document_images FOR EACH ROW EXECUTE FUNCTION immutable_record();
