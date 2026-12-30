import {pageKeys} from "./pages.js";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { integer, MAX_GRAMS } from "@carniceria/domain";
import {
  OperationError,
  lockActor,
  uuid,
  type Actor,
  type Handler,
  type Json,
} from "./operations.js";
import { nameKey } from "./catalog.js";
import { pieceQuantity, pieceCondition } from "./inventory.js";
function object(v: Json, keys: string[]) {
  if (
    !v ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    Object.keys(v).sort().join() !== keys.sort().join()
  )
    throw new OperationError("INVALID_REQUEST", 400);
  return v as Record<string, Json>;
}
function text(v: Json, max = 500) {
  if (
    typeof v !== "string" ||
    !v.trim() ||
    v.trim().length > max ||
    /[\p{Cc}\p{Cf}]/u.test(v.replace(/[\r\n\t]/g, ""))
  )
    throw new OperationError("DOCUMENTATION_REQUIRED", 400);
  return v.trim();
}
const id = (v: Json) => uuid(text(v, 36));
function grams(v: Json, positive = false) {
  try {
    return integer(v, MAX_GRAMS, positive).toString();
  } catch {
    throw new OperationError("INVALID_WEIGHT", 400);
  }
}
function version(v: Json) {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1)
    throw new OperationError("INVALID_VERSION", 400);
  return v;
}
function date(v: Json) {
  const s = text(v, 10);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(s) ||
    s.startsWith("0000-") ||
    !Number.isFinite(Date.parse(s)) ||
    new Date(s).toISOString().slice(0, 10) !== s
  )
    throw new OperationError("INVALID_DATE", 400);
  return s;
}
function condition(v: Json) {
  if (typeof v !== "string" || !["ambient", "fresh", "chilled", "frozen"].includes(v))
    throw new OperationError("INVALID_CONDITION", 400);
  return v;
}
async function balance(
  db: pg.PoolClient,
  a: Actor,
  lotId: string,
  locationId: string,
) {
  const r = (
    await db.query(
      `SELECT b.grams::text,b.version,COALESCE(b.current_condition,l.condition) AS condition,l.condition AS original_condition,l.reference,l.source_id,s.name AS source_name,x.name AS location_name FROM stock_balances b JOIN lots l ON (l.business_id,l.id)=(b.business_id,b.lot_id) JOIN stock_sources s ON (s.business_id,s.id)=(l.business_id,l.source_id) JOIN locations x ON (x.business_id,x.id)=(b.business_id,b.location_id) WHERE b.business_id=$1 AND b.lot_id=$2 AND b.location_id=$3 FOR UPDATE OF b`,
      [a.businessId, lotId, locationId],
    )
  ).rows[0];
  if (!r) throw new OperationError("NOT_FOUND", 404);
  return r;
}
async function entry(
  db: pg.PoolClient,
  a: Actor,
  operationId: string,
  lotId: string,
  locationId: string,
  kind: string,
  delta: string | null,
  reason: string,
) {
  await db.query(
    "INSERT INTO inventory_entries(business_id,id,operation_id,lot_id,location_id,kind,delta_grams,reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
    [
      a.businessId,
      randomUUID(),
      operationId,
      lotId,
      locationId,
      kind,
      delta,
      reason,
    ],
  );
}
async function duplicate(
  db: pg.PoolClient,
  a: Actor,
  table: "stock_counts" | "stock_movements",
  recordId: string,
  reference: string,
) {
  if (
    (
      await db.query(
        `SELECT 1 FROM ${table} WHERE business_id=$1 AND (id=$2 OR reference_key=$3)`,
        [a.businessId, recordId, nameKey(reference)],
      )
    ).rowCount
  )
    throw new OperationError("STOCK_RECORD_DUPLICATE");
}
function pieceRecord(p: Record<string, Json>) {
  const reference = text(p.reference!, 160);
  return {lotId:id(p.lotId!),reference,referenceKey:nameKey(reference),date:date(p.date!),reason:text(p.reason!)};
}
type PieceRecord = ReturnType<typeof pieceRecord> & {pieces:number};
async function pieceLot(db:pg.PoolClient, business:string, lot:string) {
  const row = (await db.query(`SELECT product_id,location_id,remaining,version,
    coalesce(current_condition,condition) AS condition FROM piece_lots
    WHERE business_id=$1 AND id=$2 FOR UPDATE`,[business,lot])).rows[0];
  if (!row) throw new OperationError("NOT_FOUND",404);
  return row;
}
async function checkPieceRecord(db:pg.PoolClient, business:string, type:string, p:PieceRecord, expected?:number) {
  if ((await db.query(`SELECT FROM operations WHERE business_id=$1 AND command_type=$2
      AND result->>'referenceKey'=$3`,[business,type,p.referenceKey])).rowCount)
    throw new OperationError("STOCK_RECORD_DUPLICATE");
  const lot = await pieceLot(db,business,p.lotId);
  if (lot.version!==expected) throw new OperationError("VERSION_CONFLICT");
  return lot;
}
export const stockMovementHandlers: Record<string, Handler> = {
  "piece.count": {
    roles:["admin"],
    normalize(raw) {
      const p = object(raw,["lotId","pieces","condition","reference","date","reason"]);
      return {...pieceRecord(p),pieces:pieceQuantity(p.pieces!),condition:pieceCondition(p.condition!)};
    },
    async apply(db,a,c) {
      const p = c.payload as PieceRecord & {condition:string};
      const lot = await checkPieceRecord(db,a.businessId,c.type,p,c.expectedVersions.lot);
      const result = {id:c.operationId,...p,productId:lot.product_id,locationId:lot.location_id,
        before:lot.remaining,beforeCondition:lot.condition,version:lot.version};
      return {result,audit:result};
    },
  },
  "piece.adjust": {
    roles:["admin"],
    normalize(raw) {
      const p = object(raw,["countId","reason"]);
      return {countId:id(p.countId!),reason:text(p.reason!)};
    },
    async apply(db,a,c) {
      const p = c.payload as {countId:string;reason:string};
      const count = (await db.query(`SELECT result FROM operations
        WHERE business_id=$1 AND operation_id=$2 AND command_type='piece.count'`,
        [a.businessId,p.countId])).rows[0]?.result;
      if (!count) throw new OperationError("NOT_FOUND",404);
      if ((await db.query(`SELECT FROM operations WHERE business_id=$1 AND command_type='piece.adjust'
        AND result->>'countId'=$2`,[a.businessId,p.countId])).rowCount)
        throw new OperationError("COUNT_ALREADY_ADJUSTED");
      const lot = await pieceLot(db,a.businessId,count.lotId);
      if (lot.version!==count.version) throw new OperationError("COUNT_STALE");
      const delta = count.pieces - lot.remaining;
      await db.query(`UPDATE piece_lots SET remaining=$3,current_condition=$4,version=version+1
        WHERE business_id=$1 AND id=$2`,[a.businessId,count.lotId,count.pieces,count.condition]);
      if (delta) await db.query("INSERT INTO piece_entries VALUES ($1,$2,$3,0,$4,'adjustment')",
        [a.businessId,c.operationId,count.lotId,delta]);
      const result = {id:c.operationId,...p,lotId:count.lotId,productId:lot.product_id,
        before:lot.remaining,after:count.pieces,beforeCondition:lot.condition,condition:count.condition,delta};
      return {result,audit:result,events:[{type:"piece.adjusted",payload:{lotId:count.lotId,delta}}]};
    },
  },
  "piece.move": {
    roles:["admin"],
    normalize(raw) {
      const transfer = !!raw && typeof raw==="object" && !Array.isArray(raw) && raw.kind==="transfer";
      const p = object(raw,["lotId","kind","pieces","reference","date","reason",...(transfer?["destinationId"]:[])]);
      if (typeof p.kind!=="string" || !["transfer","gift","waste"].includes(p.kind))
        throw new OperationError("INVALID_REQUEST",400);
      return {...pieceRecord(p),kind:p.kind,pieces:pieceQuantity(p.pieces!,1),
        destinationId:transfer?id(p.destinationId!):null};
    },
    async apply(db,a,c) {
      const p = c.payload as PieceRecord & {kind:string;destinationId:string|null};
      const b = a.businessId;
      const lot = await checkPieceRecord(db,b,c.type,p,c.expectedVersions.lot);
      if (p.pieces>lot.remaining) throw new OperationError("INSUFFICIENT_STOCK");
      let destinationLotId = null;
      if (p.destinationId) {
        if (lot.location_id===p.destinationId) throw new OperationError("SAME_LOCATION",400);
        if (!(await db.query("SELECT FROM locations WHERE business_id=$1 AND id=$2",[b,p.destinationId])).rowCount)
          throw new OperationError("NOT_FOUND",404);
        destinationLotId = randomUUID();
        await db.query(`INSERT INTO piece_lots(business_id,id,product_id,location_id,received,remaining,
            condition,origin_operation_id,parent_id) VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8)`,
          [b,destinationLotId,lot.product_id,p.destinationId,p.pieces,lot.condition,c.operationId,p.lotId]);
        await db.query("INSERT INTO piece_entries VALUES ($1,$2,$3,0,$4,'transfer_in')",
          [b,c.operationId,destinationLotId,p.pieces]);
      }
      await db.query("UPDATE piece_lots SET remaining=remaining-$3,version=version+1 WHERE business_id=$1 AND id=$2",
        [b,p.lotId,p.pieces]);
      await db.query("INSERT INTO piece_entries VALUES ($1,$2,$3,0,$4,$5)",
        [b,c.operationId,p.lotId,-p.pieces,p.destinationId?"transfer_out":p.kind]);
      const result = {id:c.operationId,...p,productId:lot.product_id,locationId:lot.location_id,
        before:lot.remaining,after:lot.remaining-p.pieces,condition:lot.condition,destinationLotId};
      return {result,audit:result,events:[{type:"piece.moved",payload:{lotId:p.lotId,kind:p.kind,pieces:p.pieces}}]};
    },
  },
  "count.record": {
    roles: ["admin"],
    normalize(value) {
      const p = object(value, [
        "id",
        "reference",
        "observedOn",
        "reason",
        "evidence",
        "lines",
      ]);
      if (!Array.isArray(p.lines) || !p.lines.length || p.lines.length > 100)
        throw new OperationError("INVALID_REQUEST", 400);
      const lines = p.lines.map((v) => {
        const l = object(v, [
          "lotId",
          "locationId",
          "version",
          "grams",
          "condition",
        ]);
        return {
          lotId: id(l.lotId!),
          locationId: id(l.locationId!),
          version: version(l.version!),
          grams: grams(l.grams!),
          condition: condition(l.condition!),
        };
      });
      if (
        new Set(lines.map((l) => l.lotId + ":" + l.locationId)).size !==
        lines.length
      )
        throw new OperationError("DUPLICATE_LOT", 400);
      return {
        id: id(p.id!),
        reference: text(p.reference!, 160),
        observedOn: date(p.observedOn!),
        reason: text(p.reason!),
        evidence: text(p.evidence!, 1000),
        lines,
      };
    },
    async apply(db, a, c) {
      const p = c.payload as unknown as {
        id: string;
        reference: string;
        observedOn: string;
        reason: string;
        evidence: string;
        lines: {
          lotId: string;
          locationId: string;
          version: number;
          grams: string;
          condition: string;
        }[];
      };
      await duplicate(db, a, "stock_counts", p.id, p.reference);
      await db.query(
        "INSERT INTO stock_counts(business_id,id,reference,reference_key,observed_on,reason,evidence,operation_id,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [
          a.businessId,
          p.id,
          p.reference,
          nameKey(p.reference),
          p.observedOn,
          p.reason,
          p.evidence,
          c.operationId,
          a.userId,
        ],
      );
      for (const l of p.lines) {
        const r = await balance(db, a, l.lotId, l.locationId);
        if (r.version !== l.version)
          throw new OperationError("VERSION_CONFLICT");
        await db.query(
          "INSERT INTO stock_count_lines VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
          [
            a.businessId,
            p.id,
            l.lotId,
            l.locationId,
            r.grams,
            r.condition,
            r.version,
            l.grams,
            l.condition,
            JSON.stringify({
              sourceId: r.source_id,
              sourceName: r.source_name,
              reference: r.reference,
              locationName: r.location_name,
              originalCondition: r.original_condition,
            }),
          ],
        );
      }
      return {
        result: { id: p.id, adjusted: false },
        audit: c.payload,
        events: [{ type: "inventory.counted", payload: { countId: p.id } }],
      };
    },
  },
  "count.adjust": {
    roles: ["admin"],
    normalize(value) {
      const p = object(value, ["countId", "reason", "evidence"]);
      return {
        countId: id(p.countId!),
        reason: text(p.reason!),
        evidence: text(p.evidence!, 1000),
      };
    },
    async apply(db, a, c) {
      const p = c.payload as {
        countId: string;
        reason: string;
        evidence: string;
      };
      const lines = (
        await db.query(
          "SELECT * FROM stock_count_lines WHERE business_id=$1 AND count_id=$2 ORDER BY lot_id,location_id",
          [a.businessId, p.countId],
        )
      ).rows;
      if (!lines.length) throw new OperationError("NOT_FOUND", 404);
      if (
        (
          await db.query(
            "SELECT 1 FROM stock_adjustments WHERE business_id=$1 AND count_id=$2",
            [a.businessId, p.countId],
          )
        ).rowCount
      )
        throw new OperationError("COUNT_ALREADY_ADJUSTED");
      const sources = new Set<string>();
      const changes: Json[] = [];
      for (const l of lines) {
        const r = await balance(db, a, l.lot_id, l.location_id);
        if (r.version !== l.balance_version)
          throw new OperationError("COUNT_STALE");
        const after = String(l.observed_grams),
          delta =
            r.grams === null
              ? null
              : (BigInt(after) - BigInt(r.grams)).toString();
        await db.query(
          "UPDATE stock_balances SET grams=$4,current_condition=$5,version=version+1 WHERE business_id=$1 AND lot_id=$2 AND location_id=$3",
          [a.businessId, l.lot_id, l.location_id, after, l.observed_condition],
        );
        await entry(
          db,
          a,
          c.operationId,
          l.lot_id,
          l.location_id,
          r.grams === null ? "stock_reconciled" : "count_adjustment",
          delta,
          p.reason,
        );
        sources.add(r.source_id);
        changes.push({
          lotId: l.lot_id,
          locationId: l.location_id,
          beforeGrams: r.grams,
          afterGrams: after,
          deltaGrams: delta,
          beforeCondition: r.condition,
          afterCondition: l.observed_condition,
        });
      }
      await db.query(
        "INSERT INTO stock_adjustments(business_id,count_id,reason,evidence,operation_id,actor_id) VALUES($1,$2,$3,$4,$5,$6)",
        [
          a.businessId,
          p.countId,
          p.reason,
          p.evidence,
          c.operationId,
          a.userId,
        ],
      );
      for (const source of sources)
        await db.query(
          "UPDATE stock_sources SET version=version+1 WHERE business_id=$1 AND id=$2",
          [a.businessId, source],
        );
      return {
        result: { id: p.countId, adjusted: true },
        audit: { ...p, changes },
        events: [
          { type: "inventory.adjusted", payload: { countId: p.countId } },
        ],
      };
    },
  },
  "stock.move": {
    roles: ["admin"],
    normalize(value) {
      const p = object(value, [
        "id",
        "reference",
        "kind",
        "performedOn",
        "reason",
        "evidence",
        "lotId",
        "locationId",
        "version",
        "grams",
        "destinationId",
        "destinationVersion",
      ]);
      if (
        typeof p.kind !== "string" ||
        !["gift", "waste", "transfer"].includes(p.kind)
      )
        throw new OperationError("INVALID_REQUEST", 400);
      const locationId = id(p.locationId!),
        destinationId = p.kind === "transfer" ? id(p.destinationId!) : null;
      if (
        p.kind !== "transfer" &&
        (p.destinationId !== null || p.destinationVersion !== null)
      )
        throw new OperationError("INVALID_REQUEST", 400);
      if (destinationId === locationId)
        throw new OperationError("SAME_LOCATION", 400);
      const destinationVersion =
        p.destinationVersion === null ? null : version(p.destinationVersion!);
      return {
        id: id(p.id!),
        reference: text(p.reference!, 160),
        kind: p.kind,
        performedOn: date(p.performedOn!),
        reason: text(p.reason!),
        evidence: text(p.evidence!, 1000),
        lotId: id(p.lotId!),
        locationId,
        version: version(p.version!),
        grams: grams(p.grams!, true),
        destinationId,
        destinationVersion,
      };
    },
    async apply(db, a, c) {
      const p = c.payload as unknown as {
        id: string;
        reference: string;
        kind: string;
        performedOn: string;
        reason: string;
        evidence: string;
        lotId: string;
        locationId: string;
        version: number;
        grams: string;
        destinationId: string | null;
        destinationVersion: number | null;
      };
      await duplicate(db, a, "stock_movements", p.id, p.reference);
      const r = await balance(db, a, p.lotId, p.locationId);
      if (r.version !== p.version) throw new OperationError("VERSION_CONFLICT");
      if (r.grams === null || r.condition === "unknown")
        throw new OperationError("STOCK_UNKNOWN");
      if (BigInt(r.grams) < BigInt(p.grams))
        throw new OperationError("INSUFFICIENT_STOCK");
      let destinationName: string | null = null,
        beforeDestination: string | null = null,
        afterDestination: string | null = null;
      if (p.kind === "transfer") {
        const loc = (
          await db.query(
            "SELECT name FROM locations WHERE business_id=$1 AND id=$2",
            [a.businessId, p.destinationId],
          )
        ).rows[0];
        if (!loc) throw new OperationError("NOT_FOUND", 404);
        destinationName = loc.name;
        const dst = (
          await db.query(
            "SELECT grams::text,version,COALESCE(current_condition,$4) AS condition FROM stock_balances WHERE business_id=$1 AND lot_id=$2 AND location_id=$3 FOR UPDATE",
            [a.businessId, p.lotId, p.destinationId, r.original_condition],
          )
        ).rows[0];
        if ((dst?.version ?? null) !== p.destinationVersion)
          throw new OperationError("VERSION_CONFLICT");
        if (
          dst &&
          (dst.grams === null ||
            (dst.grams !== "0" && dst.condition !== r.condition))
        )
          throw new OperationError("DESTINATION_UNRESOLVED");
        beforeDestination = dst?.grams ?? "0";
        afterDestination = grams(
          (BigInt(beforeDestination!) + BigInt(p.grams)).toString(),
        );
        await db.query(
          "INSERT INTO stock_balances(business_id,lot_id,location_id,grams,current_condition) VALUES($1,$2,$3,$4,$5) ON CONFLICT(business_id,lot_id,location_id) DO UPDATE SET grams=EXCLUDED.grams,current_condition=EXCLUDED.current_condition,version=stock_balances.version+1",
          [
            a.businessId,
            p.lotId,
            p.destinationId,
            afterDestination,
            r.condition,
          ],
        );
        await entry(
          db,
          a,
          c.operationId,
          p.lotId,
          p.destinationId!,
          "transfer_in",
          p.grams,
          p.reason,
        );
      }
      const after = (BigInt(r.grams) - BigInt(p.grams)).toString();
      await db.query(
        "UPDATE stock_balances SET grams=$4,version=version+1 WHERE business_id=$1 AND lot_id=$2 AND location_id=$3",
        [a.businessId, p.lotId, p.locationId, after],
      );
      await entry(
        db,
        a,
        c.operationId,
        p.lotId,
        p.locationId,
        p.kind === "transfer" ? "transfer_out" : p.kind,
        "-" + p.grams,
        p.reason,
      );
      const snapshot = {
        reference: r.reference,
        sourceId: r.source_id,
        sourceName: r.source_name,
        locationName: r.location_name,
        condition: r.condition,
        beforeGrams: r.grams,
        afterGrams: after,
        destinationName,
        beforeDestination,
        afterDestination,
      };
      await db.query(
        "INSERT INTO stock_movements(business_id,id,reference,reference_key,kind,performed_on,reason,evidence,lot_id,location_id,destination_id,grams,snapshot,operation_id,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)",
        [
          a.businessId,
          p.id,
          p.reference,
          nameKey(p.reference),
          p.kind,
          p.performedOn,
          p.reason,
          p.evidence,
          p.lotId,
          p.locationId,
          p.destinationId,
          p.grams,
          JSON.stringify(snapshot),
          c.operationId,
          a.userId,
        ],
      );
      await db.query(
        "UPDATE stock_sources SET version=version+1 WHERE business_id=$1 AND id=$2",
        [a.businessId, r.source_id],
      );
      return {
        result: { id: p.id, kind: p.kind, grams: p.grams, incomeCents: "0" },
        audit: { ...(c.payload as Record<string, Json>), snapshot },
        events: [
          {
            type: "inventory.moved",
            payload: { movementId: p.id, kind: p.kind },
          },
        ],
      };
    },
  },
};
export async function readStockMovements(pool: pg.Pool, actor: Actor, query:unknown={}) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await lockActor(db, actor, ["admin"], "read");
    const countsPage = await pageKeys(db,actor,"counts",query);
    const counts = (
      await db.query(
        `SELECT c.id,c.reference,c.observed_on::text AS "observedOn",c.reason,c.evidence,c.recorded_at AS "recordedAt",(SELECT json_build_object('reason',a.reason,'evidence',a.evidence,'recordedAt',a.recorded_at) FROM stock_adjustments a WHERE (a.business_id,a.count_id)=(c.business_id,c.id)) AS adjustment,(SELECT json_agg(json_build_object('lotId',l.lot_id,'locationId',l.location_id,'beforeGrams',l.before_grams::text,'beforeCondition',l.before_condition,'version',l.balance_version,'observedGrams',l.observed_grams::text,'observedCondition',l.observed_condition,'snapshot',l.snapshot) ORDER BY l.lot_id,l.location_id) FROM stock_count_lines l WHERE (l.business_id,l.count_id)=(c.business_id,c.id)) AS lines FROM stock_counts c WHERE c.business_id=$1 AND c.id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],c.id)`,
        [actor.businessId,countsPage.ids],
      )
    ).rows;
    const movementsPage = await pageKeys(db,actor,"movements",query);
    const movements = (
      await db.query(
        `SELECT id,reference,kind,performed_on::text AS "performedOn",reason,evidence,grams::text,snapshot,recorded_at AS "recordedAt" FROM stock_movements WHERE business_id=$1 AND id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],id)`,
        [actor.businessId,movementsPage.ids],
      )
    ).rows;
    await db.query("COMMIT");
    return {
      pages:{counts:countsPage.next,movements:movementsPage.next}, counts, movements };
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
