import { OperationError, uuid, lockActor } from "./operations.js";

const today="(clock_timestamp() AT TIME ZONE 'America/Mexico_City')::date";
const current=`retired_at IS NULL AND (retention_until IS NULL OR retention_until>=${today})`;
const validDate=v=>typeof v==="string"&&/^[1-9]\d{3}-\d\d-\d\d$/.test(v)&&
  Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;

// Independent of notification preferences. Scans for missed expirations at restart.
export async function expireCustomers(pool,instance){
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    const {rows:[shop]}=await db.query(`SELECT b.id FROM businesses b JOIN hc_profiles p ON b.id=p.business_id
      WHERE p.instance=$1 AND b.recovery_state='ready' FOR UPDATE OF b`,[instance]);
    if(shop){
      await db.query(`UPDATE hc_customers SET name='Ficha retirada',contact='',consent=false,reminder=NULL,
        retired_at=clock_timestamp(),version=version+1 WHERE business_id=$1 AND retired_at IS NULL AND retention_until<${today}`,[shop.id]);
      await db.query("SELECT hc_expire_crm_drafts($1)",[shop.id]);
    }
    await db.query("COMMIT");
  }catch(e){await db.query("ROLLBACK");throw e}
  finally{db.release()}
}

function check(ok, reason = "INVALID_CUSTOMER") {
  if (!ok)
    throw new OperationError(reason, reason === "INVALID_CUSTOMER" ? 400 : 409);
}
export const customerHandlers = {
  "customer.save": {
    roles: ["admin"],
    normalize(p) {
      check(
        p &&
          typeof p.name === "string" &&
          p.name.trim() &&
          p.name.length <= 120 &&
          typeof p.contact === "string" &&
          p.contact.length <= 160 &&
          typeof p.consent === "boolean",
      );
      check(!p.reminder||validDate(p.reminder));
      check(p.retentionUntil==null||validDate(p.retentionUntil));
      check(!p.reminder||!p.retentionUntil||p.reminder<=p.retentionUntil);
      check(p.consent || (!p.contact && !p.reminder), "CONSENT_REQUIRED");
      return {
        id: uuid(p.id),
        name: p.name.trim(),
        contact: p.contact.trim(),
        consent: p.consent,
        reminder: p.reminder || null,
        ...(p.retentionUntil!==undefined?{retentionUntil:p.retentionUntil}:{}),
      };
    },
    async apply(db, a, c) {
      const p = c.payload;
      const params = [
        a.businessId,
        p.id,
        p.name,
        p.contact,
        p.consent,
        p.reminder,
      ];
      const revision = c.expectedVersions.customer;
      if(p.retentionUntil)check((await db.query(`SELECT $1::date>=${today} AS ok`,[p.retentionUntil])).rows[0].ok,'RETENTION_EXPIRED');
      const row = revision
        ? await db.query(
            `UPDATE hc_customers SET name=$3,contact=$4,consent=$5,reminder=$6,version=version+1,
              retention_until=CASE WHEN $8 THEN $9::date ELSE retention_until END
       WHERE business_id=$1 AND id=$2 AND version=$7 AND ${current}
         AND ($8 OR $6::date IS NULL OR retention_until IS NULL OR $6::date<=retention_until)
       RETURNING id,version`,
            [...params, revision,p.retentionUntil!==undefined,p.retentionUntil??null],
          )
        : await db.query(
            `INSERT INTO hc_customers(business_id,id,name,contact,consent,reminder,retention_until) VALUES($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT DO NOTHING RETURNING id,version`,
            [...params,p.retentionUntil??null],
          );
      check(row.rowCount, "STALE");
      return {
        result: row.rows[0],
        audit: { ...row.rows[0], consent: p.consent },
      };
    },
  },
  "customer.link": {
    roles: ["admin"],
    normalize(p) {
      return { id: uuid(p.id), sale: uuid(p.sale) };
    },
    async apply(db, a, c) {
      const r = await db.query(
        `INSERT INTO hc_customer_sales(business_id,customer_id,sale_id)
       SELECT b.business_id,b.id,s.id FROM hc_customers b JOIN checkout_sales s USING(business_id)
       WHERE b.business_id=$1 AND b.id=$2 AND s.id=$3 AND b.consent AND b.version=$4 AND ${current} ON CONFLICT DO NOTHING`,
        [
          a.businessId,
          c.payload.id,
          c.payload.sale,
          c.expectedVersions.customer,
        ],
      );
      check(r.rowCount, "STALE");
      return { result: {linked:true}, audit: {linked:true} };
    },
  },
};
export async function readCustomers(pool, a, query = {}) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await lockActor(db, a, ["admin"], "read");
    if(query.export!==undefined){
      const customerId=uuid(query.export);
      const {rows:[customer]}=await db.query(`SELECT id,name,contact,consent,version,reminder::text,retention_until::text AS "retentionUntil"
        FROM hc_customers WHERE business_id=$1 AND id=$2 AND ${current}`,[a.businessId,customerId]);
      if(!customer)throw new OperationError('NOT_FOUND',404);
      const sales=customer.consent?(await db.query(`SELECT s.id,s.recorded_at AS date,s.total::int,s.lines
        FROM hc_customer_sales l JOIN checkout_sales s ON (s.business_id,s.id)=(l.business_id,l.sale_id)
        WHERE l.business_id=$1 AND l.customer_id=$2 ORDER BY s.recorded_at,s.id`,[a.businessId,customerId])).rows:[];
      await db.query('COMMIT');
      return {customer,sales:sales.map(s=>({...s,lines:s.lines.map(({name,grams,pieces,amount,price})=>({
        name,...(pieces?{pieces}:{grams}),amount,price
      }))}))};
    }
    const customers = (
      await db.query(
        `SELECT c.id,c.name,c.contact,c.consent,c.version,c.reminder::text,c.retention_until::text AS "retentionUntil",
     CASE WHEN c.consent THEN ARRAY(SELECT sale_id FROM hc_customer_sales s WHERE s.business_id=c.business_id AND s.customer_id=c.id ORDER BY sale_id) ELSE ARRAY[]::uuid[] END AS sales
     FROM hc_customers c WHERE business_id=$1 AND ${current} AND strpos(lower(name),lower($2))>0
     ORDER BY c.name,c.id LIMIT 100`,
        [a.businessId, query.search || ""],
      )
    ).rows;
    await db.query("COMMIT");
    return { customers };
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
