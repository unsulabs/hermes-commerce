import { OperationError, uuid } from "./operations.js";
import { expireCustomers } from "./customers.js";

// Daily snapshot and on-demand status. No background model calls or automatic purchases.
const initial = {
  version: 1,
  settings: { enabled: false, time: "09:00", minimums: [] },
};
async function latest(db, business) {
  const result = await db.query(
    `SELECT result FROM operations WHERE business_id=$1 AND command_type='routine.save'
   ORDER BY (result->>'version')::integer DESC LIMIT 1`,
    [business],
  );
  return result.rows[0]?.result ?? initial;
}

async function minimums(db, business, rules) {
  if (!rules.length) return [];
  const r = await db.query(
    `WITH rules AS (
   SELECT * FROM jsonb_to_recordset($2::jsonb) AS r(unit text,"itemId" uuid,"locationId" uuid,minimum integer)
 )
 SELECT r.*,x.name AS location,coalesce(s.name,p.name) AS name,
   CASE WHEN r.unit='piece' THEN
     (SELECT sum(remaining)::float8 FROM piece_lots WHERE business_id=$1 AND product_id=p.id AND location_id=x.id)
   ELSE (SELECT CASE WHEN bool_or(b.grams IS NULL) THEN NULL ELSE sum(b.grams)::float8 END
     FROM stock_balances b JOIN lots l ON (l.business_id,l.id)=(b.business_id,b.lot_id)
     WHERE b.business_id=$1 AND l.source_id=s.id AND b.location_id=x.id) END AS available
 FROM rules r JOIN locations x ON x.business_id=$1 AND x.id=r."locationId"
 LEFT JOIN stock_sources s ON r.unit='kg' AND s.business_id=$1 AND s.id=r."itemId"
 LEFT JOIN products p ON r.unit='piece' AND p.business_id=$1 AND p.id=r."itemId" AND p.sale_unit='piece'
 WHERE s.id IS NOT NULL OR p.id IS NOT NULL ORDER BY x.name, r."itemId"`,
    [business, JSON.stringify(rules)],
  );
  if (r.rowCount !== rules.length)
    throw new OperationError("UNKNOWN_STOCK_RULE");
  return r.rows;
}

export const routineHandlers = {
  "routine.save": {
    roles: ["admin"],
    normalize(p) {
      if (
        typeof p?.enabled !== "boolean" ||
        typeof p.time !== "string" ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(p.time) ||
        !Array.isArray(p.minimums) ||
        p.minimums.length > 100
      )
        throw new OperationError("INVALID_ROUTINE", 400);
      const seen = new Set();
      const rules = p.minimums.map((r) => {
        if (
          !["kg", "piece"].includes(r?.unit) ||
          !Number.isSafeInteger(r.minimum) ||
          r.minimum < 1 ||
          r.minimum > 1e9
        )
          throw new OperationError("INVALID_MINIMUM", 400);
        const itemId = uuid(r.itemId),
          locationId = uuid(r.locationId),
          key = [r.unit, itemId, locationId].join("/");
        if (seen.has(key)) throw new OperationError("DUPLICATE_MINIMUM", 400);
        seen.add(key);
        return { unit: r.unit, itemId, locationId, minimum: r.minimum };
      });
      return { enabled: p.enabled, time: p.time, minimums: rules };
    },
    async apply(db, a, c) {
      const previous = await latest(db, a.businessId);
      if (previous.version !== c.expectedVersions.routine)
        throw new OperationError("STALE");
      await minimums(db, a.businessId, c.payload.minimums);
      const version = previous.version + 1;
      return {
        result: { version, settings: c.payload },
        audit: { version, enabled: c.payload.enabled },
      };
    },
  },
};

// Closing a shift does not settle receipts. The last correction replaces
// the full original allocation even when the payment method changes.
export async function outstandingPayments(db, business) {
  const { rows: [row] } = await db.query(
    `WITH changes AS (
       SELECT DISTINCT ON (result->>'sale') result->>'sale' AS sale, result
       FROM operations WHERE business_id=$1 AND command_type='correctSale'
       ORDER BY result->>'sale',recorded_at DESC,operation_id DESC
     ), payable AS (
       SELECT sale_id::text AS sale, method::text FROM checkout_payments p
       WHERE p.business_id=$1 AND method IN ('card','transfer') AND amount>0
       AND NOT EXISTS (SELECT 1 FROM changes WHERE sale=p.sale_id::text)
       UNION ALL
       SELECT sale, method FROM changes CROSS JOIN (VALUES ('card'),('transfer')) AS m(method)
       WHERE result->>'voided' IS DISTINCT FROM 'true'
       AND coalesce((result->'settlement'->'actual'->>method)::bigint,
                    (result->'payments'->>method)::bigint,0)>0
     )
     SELECT count(*)::int AS n FROM payable p WHERE NOT EXISTS (
       SELECT 1 FROM operations o WHERE o.business_id=$1 AND o.command_type='verifyPayment'
       AND o.result->>'sale'=p.sale AND o.result->>'method'=p.method
     )`,[business]);
  return row.n;
}

export function forecast(row, history) {
  const sold = Number(history?.sold);
  if (!Number.isSafeInteger(row.available) || row.available < 0 ||
      !Number.isSafeInteger(sold) || sold <= 0 || history.active < 14 ||
      history.first > history.from) return null;
  const days = 28;
  return { days, sold, from: history.from, to: history.to,
    coverageDays: Number(BigInt(row.available)*BigInt(days)/BigInt(sold)) };
}

export async function withHistory(db, business, rows, day) {
  if (!rows.length) return rows;
  const {rows: history} = await db.query(
    `WITH watched AS (
      SELECT * FROM jsonb_to_recordset($3::jsonb) AS w(unit text,"itemId" uuid,"locationId" uuid)
    ), movements AS (
      SELECT 'kg' AS unit,l.source_id AS item,e.location_id AS location,
        e.operation_id AS sale,-e.delta_grams AS amount
        FROM inventory_entries e JOIN lots l ON l.business_id=e.business_id AND l.id=e.lot_id
        JOIN watched w ON w.unit='kg' AND w."itemId"=l.source_id AND w."locationId"=e.location_id
        WHERE e.business_id=$1 AND e.kind='sale'
      UNION ALL
      SELECT 'piece',l.product_id,l.location_id,e.operation_id,-e.delta
        FROM piece_entries e JOIN piece_lots l ON l.business_id=e.business_id AND l.id=e.lot_id
        JOIN watched w ON w.unit='piece' AND w."itemId"=l.product_id AND w."locationId"=l.location_id
        WHERE e.business_id=$1 AND e.kind='sale'
    ), sales AS (
      SELECT m.*, (s.recorded_at AT TIME ZONE 'America/Mexico_City')::date AS d
      FROM movements m JOIN checkout_sales s ON s.id=m.sale AND s.business_id=$1
      WHERE NOT EXISTS (SELECT 1 FROM operations o WHERE o.business_id=$1
        AND o.command_type='correctSale' AND o.result->>'sale'=m.sale::text
        AND o.result->>'voided'='true')
    )
    SELECT unit,item,location, min(d)::text AS first,($2::date-28)::text AS "from",
      ($2::date-1)::text AS "to", count(DISTINCT d) FILTER (WHERE d >= $2::date-28)::int AS active,
      sum(amount) FILTER (WHERE d >= $2::date-28) AS sold
    FROM sales WHERE d < $2::date
    GROUP BY unit,item,location`,[business,day,JSON.stringify(rows)]);
  return rows.map(r => ({...r,forecast:forecast(r,history.find(h=>
    h.unit===r.unit && h.item===r.itemId && h.location===r.locationId))}));
}

export async function readRoutine(db, a) {
  if (a.role !== "admin") return null;
  const config = await latest(db, a.businessId);
  const { settings } = config;
  const {
    rows: [clock],
  } = await db.query(
    `SELECT local_stamp::date::text AS day,
    to_char(local_stamp,'HH24:MI') >= $1 AND $2::boolean AS due
    FROM (SELECT now() AT TIME ZONE 'America/Mexico_City' AS local_stamp) t`,
    [settings.time, settings.enabled],
  );
  const data = {
    ...config,
    ...clock,
    restock: [],
    pendingOrders: 0,
    openDays: 0,
    unverified: 0,
  };
  if (!clock.due) return data;
  const counts = await db.query(
    `WITH orders AS (
    SELECT DISTINCT ON(result->>'id') result FROM operations WHERE business_id=$1 AND command_type='order.save'
    ORDER BY result->>'id',(result->>'version')::int DESC
  ), shifts AS (SELECT id FROM register_days WHERE business_id=$1 AND closed_at IS NULL)
  SELECT (SELECT count(*)::int FROM shifts) AS "openDays",
    (SELECT count(*)::int FROM orders o WHERE o.result->>'status'<>'delivered' AND NOT o.result?'cancelled'
      AND NOT EXISTS(SELECT FROM checkout_sales s WHERE s.business_id=$1 AND s.draft_id=(o.result->>'draft')::uuid)) AS "pendingOrders"`,
    [a.businessId],
  );
  const rows = await minimums(db, a.businessId, settings.minimums);
  return {
    ...data,
    ...counts.rows[0],
    unverified: await outstandingPayments(db,a.businessId),
    restock: await withHistory(db,a.businessId,rows.filter(
      (r) => r.available === null || r.available < r.minimum,
    ),clock.day),
  };
}

// An enabled routine produces one administrative inbox entry per local date.
// Missing a minute (sleep or a restart) does not skip the remainder of the day.
export async function dailyReport(pool, instance) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const {rows:[shop]} = await db.query(
      `SELECT p.business_id AS id,b.recovery_generation AS generation
       FROM hc_profiles p JOIN businesses b ON p.business_id=b.id
       WHERE p.instance=$1 AND b.recovery_state='ready'
       AND NOT EXISTS (SELECT 1 FROM hc_daily_reports d
       WHERE d.business_id=b.id AND d.generation=b.recovery_generation
       AND d.business_date=(now() AT TIME ZONE 'America/Mexico_City')::date)`, [instance]);
    let inserted = false;
    if (shop) {
      const report = await readRoutine(db, {businessId:shop.id,role:"admin"});
      if (report.due) {
        const {day,version,openDays,pendingOrders,unverified,restock} = report;
        const {rows:[close]} = await db.query(
          `SELECT id,closed_at,reconciliation->'difference' AS difference
           FROM register_days WHERE business_id=$1 AND closed_at IS NOT NULL
           ORDER BY closed_at DESC,id LIMIT 1`,[shop.id]);
        const result = await db.query(
          `INSERT INTO hc_daily_reports(business_id,generation,business_date,version,summary)
           VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
          [shop.id,shop.generation,day,version,
           {openDays,pendingOrders,unverified,restock:restock.length,lastClose:close??null}]);
        inserted = !!result.rowCount;
      }
    }
    await db.query("COMMIT");
    return inserted;
  } catch (err) {
    await db.query("ROLLBACK");
    if (err.code === "40001") return false;
    throw err;
  } finally {
    db.release();
  }
}

export function scheduleReports(app, pool, instance) {
  let running;
  const tick = () => {
    if (!running) running = Promise.all([
      expireCustomers(pool,instance).catch(()=>console.error("Private maintenance did not complete. Retrying later.")),
      dailyReport(pool,instance)
      .catch(() => console.error("Could not prepare the local summary. Retrying later."))
    ]).finally(() => { running=undefined; });
  };
  const timer = setInterval(tick,60000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    await running;
  });
  tick();
}
