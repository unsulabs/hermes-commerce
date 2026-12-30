import {pageKeys} from "./pages.js";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import {sourcePolicy,saleOrigins} from "./source-policy.js";
import { integer, MAX_GRAMS } from "@carniceria/domain";
import {
  OperationError,
  lockActor,
  readSection,
  uuid,
  type Actor,
  type Handler,
  type Json,
} from "./operations.js";
import { nameKey } from "./catalog.js";
const object = (v: Json, keys: string[]) => {
  if (
    !v ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    Object.keys(v).sort().join() !== keys.sort().join()
  )
    throw new OperationError("INVALID_REQUEST", 400);
  return v as Record<string, Json>;
};
const text = (v: Json, max = 160) => {
  if (
    typeof v !== "string" ||
    !v.trim() ||
    v.trim().length > max ||
    /[\p{Cc}\p{Cf}]/u.test(v)
  )
    throw new OperationError("INVALID_NAME", 400);
  return v.trim();
};
const id = (v: Json) => uuid(text(v, 36));
function amount(v: Json, positive = false) {
  try {
    return integer(v, MAX_GRAMS, positive).toString();
  } catch {
    throw new OperationError("INVALID_WEIGHT", 400);
  }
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
const entity = (table: "stock_sources" | "locations"): Handler => ({
  roles: ["admin"],
  normalize(v) {
    const p = object(v, ["id", "name"]);
    return { id: id(p.id!), name: text(p.name!) };
  },
  async apply(db, a, c) {
    const p = c.payload as { id: string; name: string };
    if (
      (
        await db.query(
          `SELECT 1 FROM ${table} WHERE business_id=$1 AND (id=$2 OR name_key=$3)`,
          [a.businessId, p.id, nameKey(p.name)],
        )
      ).rowCount
    )
      throw new OperationError("INVENTORY_DUPLICATE");
    await db.query(
      `INSERT INTO ${table}(business_id,id,name,name_key) VALUES($1,$2,$3,$4)`,
      [a.businessId, p.id, p.name, nameKey(p.name)],
    );
    return { result: { id: p.id }, audit: p };
  },
});
export function pieceQuantity(value: Json, minimum = 0) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > 1_000_000_000)
    throw new OperationError("INVALID_PIECES", 400);
  return value;
}
export function pieceCondition(value: Json) {
  if (typeof value !== "string" || !["fresh", "chilled", "frozen", "ambient"].includes(value))
    throw new OperationError("INVALID_CONDITION", 400);
  return value;
}
export const inventoryHandlers: Record<string, Handler> = {
  "piece.opening": {
    roles: ["admin"],
    normalize(value) {
      const p = object(value, ["productId", "reference", "date", "reason", "lines"]);
      if (!Array.isArray(p.lines) || !p.lines.length || p.lines.length > 100)
        throw new OperationError("INVALID_REQUEST", 400);
      const lines = p.lines.map(raw => {
        const l = object(raw, ["locationId", "pieces", "condition"]);
        return {locationId: id(l.locationId!), pieces: pieceQuantity(l.pieces!), condition: pieceCondition(l.condition!)};
      });
      return {productId: id(p.productId!), reference: text(p.reference!), date: date(p.date!), reason: text(p.reason!, 500), lines};
    },
    async apply(db, a, c) {
      const p = c.payload as {productId:string; reference:string; date:string; reason:string;
        lines: {locationId:string; pieces:number; condition:string}[]};
      const product = (await db.query(`SELECT p.version,s.pieces FROM products p JOIN piece_stock_status s
        ON (p.business_id,p.id)=(s.business_id,s.product_id) WHERE p.business_id=$1 AND p.id=$2 AND p.active`,
        [a.businessId, p.productId])).rows[0];
      if (!product) throw new OperationError("NOT_FOUND", 404);
      if (product.version !== c.expectedVersions.product) throw new OperationError("VERSION_CONFLICT");
      if (product.pieces !== null) throw new OperationError("INVENTORY_ALREADY_OPEN");
      const places = new Set(p.lines.map(l => l.locationId));
      if ((await db.query("SELECT id FROM locations WHERE business_id=$1 AND id=ANY($2::uuid[])",
        [a.businessId, [...places]])).rowCount !== places.size) throw new OperationError("NOT_FOUND", 404);
      const lots: string[] = [];
      for (const [index, l] of p.lines.entries()) {
        if (!l.pieces) continue;
        const lot = randomUUID();
        await db.query(`INSERT INTO piece_lots(business_id,id,product_id,location_id,received,remaining,condition,origin_operation_id)
          VALUES ($1,$2,$3,$4,$5,$5,$6,$7)`, [a.businessId,lot,p.productId,l.locationId,l.pieces,l.condition,c.operationId]);
        await db.query("INSERT INTO piece_entries VALUES ($1,$2,$3,$4,$5,'opening')",
          [a.businessId,c.operationId,lot,index,l.pieces]);
        lots.push(lot);
      }
      const result = {id:c.operationId, ...p, lots};
      return {result,audit:result,events:[{type:"piece.opened",payload:{productId:p.productId}}]};
    },
  },
  "source.create": entity("stock_sources"),
  "location.create": entity("locations"),
  "product.bind-sources": {
    roles: ["admin"],
    normalize(v) {
      const p = object(v, ["productId", "sourceIds", "reason"]);
      if (!Array.isArray(p.sourceIds) || p.sourceIds.length > 30)
        throw new OperationError("INVALID_REQUEST", 400);
      const sourceIds = p.sourceIds.map(id);
      if (new Set(sourceIds).size !== sourceIds.length)
        throw new OperationError("DUPLICATE_SOURCE", 400);
      return {
        productId: id(p.productId!),
        sourceIds,
        reason: text(p.reason!, 300),
      };
    },
    async apply(db, a, c) {
      const p = c.payload as {
        productId: string;
        sourceIds: string[];
        reason: string;
      };
      const product = (
        await db.query(
          `SELECT p.binding_version,p.name,p.sale_unit,g.name family FROM products p JOIN catalog_groups g
           ON (g.business_id,g.id)=(p.business_id,p.group_id)
           WHERE p.business_id=$1 AND p.id=$2 FOR UPDATE OF p`,
          [a.businessId, p.productId],
        )
      ).rows[0];
      if (!product) throw new OperationError("NOT_FOUND", 404);
      if(product.sale_unit==="piece")throw new OperationError("SOURCE");
      if (product.binding_version !== c.expectedVersions.binding)
        throw new OperationError("VERSION_CONFLICT");
      if(p.sourceIds.length>1) throw new OperationError("SOURCE");
      if(p.sourceIds.length){
        const target=(await db.query("SELECT name FROM stock_sources WHERE business_id=$1 AND id=$2",
          [a.businessId,p.sourceIds[0]])).rows[0];
        if(!target)throw new OperationError("NOT_FOUND",404);
        const issue=(await sourcePolicy(db,a.businessId))(product.name,product.family,target.name);
        if(issue)throw new OperationError(issue);
      }
      const previous = (
        await db.query(
          "SELECT source_id FROM product_source_bindings WHERE business_id=$1 AND product_id=$2",
          [a.businessId, p.productId],
        )
      ).rows.map((r) => r.source_id);
      await db.query(
        "DELETE FROM product_source_bindings WHERE business_id=$1 AND product_id=$2",
        [a.businessId, p.productId],
      );
      for (const source of p.sourceIds)
        await db.query("INSERT INTO product_source_bindings VALUES($1,$2,$3)", [
          a.businessId,
          p.productId,
          source,
        ]);
      await db.query(
        "UPDATE products SET binding_version=binding_version+1 WHERE business_id=$1 AND id=$2",
        [a.businessId, p.productId],
      );
      return {
        result: { id: p.productId, version: product.binding_version + 1 },
        audit: { ...p, previous },
        events: [
          {
            type: "inventory.bindings.changed",
            payload: { productId: p.productId },
          },
        ],
      };
    },
  },
  "inventory.opening": {
    roles: ["admin"],
    normalize(v) {
      const p = object(v, [
        "sourceId",
        "reference",
        "observedOn",
        "reason",
        "lines",
      ]);
      if (!Array.isArray(p.lines) || p.lines.length < 1 || p.lines.length > 100)
        throw new OperationError("INVALID_REQUEST", 400);
      const lines = p.lines.map((v) => {
        const l = object(v, [
          "id",
          "reference",
          "locationId",
          "condition",
          "grams",
        ]);
        if (
          typeof l.condition !== "string" ||
          !["ambient", "fresh", "chilled", "frozen", "unknown"].includes(l.condition)
        )
          throw new OperationError("INVALID_CONDITION", 400);
        return {
          id: id(l.id!),
          reference: text(l.reference!),
          locationId: id(l.locationId!),
          condition: l.condition!,
          grams: l.grams === null ? null : amount(l.grams!),
        };
      });
      if (
        new Set(lines.map((l) => l.id)).size !== lines.length ||
        new Set(lines.map((l) => nameKey(l.reference))).size !== lines.length
      )
        throw new OperationError("DUPLICATE_LOT", 400);
      return {
        sourceId: id(p.sourceId!),
        reference: text(p.reference!),
        observedOn: date(p.observedOn!),
        reason: text(p.reason!, 500),
        lines,
      };
    },
    async apply(db, a, c) {
      const p = c.payload as {
        sourceId: string;
        reference: string;
        observedOn: string;
        reason: string;
        lines: Array<{
          id: string;
          reference: string;
          locationId: string;
          condition: string;
          grams: string | null;
        }>;
      };
      const source = (
        await db.query(
          "SELECT * FROM stock_sources WHERE business_id=$1 AND id=$2",
          [a.businessId, p.sourceId],
        )
      ).rows[0];
      if (!source) throw new OperationError("NOT_FOUND", 404);
      if (source.opening_documented)
        throw new OperationError("OPENING_ALREADY_RECORDED");
      if (source.version !== c.expectedVersions.source)
        throw new OperationError("VERSION_CONFLICT");
      for (const l of p.lines) {
        if (
          !(
            await db.query(
              "SELECT 1 FROM locations WHERE business_id=$1 AND id=$2",
              [a.businessId, l.locationId],
            )
          ).rowCount
        )
          throw new OperationError("NOT_FOUND", 404);
        if (
          (
            await db.query(
              "SELECT 1 FROM lots WHERE business_id=$1 AND id=$2",
              [a.businessId, l.id],
            )
          ).rowCount
        )
          throw new OperationError("DUPLICATE_LOT");
      }
      await db.query(
        "INSERT INTO inventory_openings(business_id,source_id,operation_id,reference,observed_on,reason,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [
          a.businessId,
          p.sourceId,
          c.operationId,
          p.reference,
          p.observedOn,
          p.reason,
          a.userId,
        ],
      );
      for (const l of p.lines) {
        await db.query(
          "INSERT INTO lots(business_id,id,source_id,reference,reference_key,condition,received_grams,origin,origin_operation_id) VALUES($1,$2,$3,$4,$5,$6,$7,'opening',$8)",
          [
            a.businessId,
            l.id,
            p.sourceId,
            l.reference,
            nameKey(l.reference),
            l.condition,
            l.grams,
            c.operationId,
          ],
        );
        await db.query(
          "INSERT INTO stock_balances(business_id,lot_id,location_id,grams) VALUES($1,$2,$3,$4)",
          [a.businessId, l.id, l.locationId, l.grams],
        );
        await db.query(
          "INSERT INTO inventory_entries(business_id,id,operation_id,lot_id,location_id,kind,delta_grams,reason) VALUES($1,$2,$3,$4,$5,'opening',$6,$7)",
          [
            a.businessId,
            randomUUID(),
            c.operationId,
            l.id,
            l.locationId,
            l.grams,
            p.reason,
          ],
        );
      }
      await db.query(
        "UPDATE stock_sources SET opening_documented=true,version=version+1 WHERE business_id=$1 AND id=$2",
        [a.businessId, p.sourceId],
      );
      return {
        result: { id: p.sourceId, lots: p.lines.length },
        audit: p,
        events: [
          { type: "inventory.opened", payload: { sourceId: p.sourceId } },
        ],
      };
    },
  },
};
export async function readInventory(pool: pg.Pool, actor: Actor, query:unknown={},snapshot?:pg.PoolClient) {
  return readSection(pool,snapshot,async db=>{
    await lockActor(db, actor, undefined, "read");
    const mode=query as {list?:string;view?:string};
    if(mode.list==="lots"){
      const page=await pageKeys(db,actor,"lots",query);
    const lots = (
      await db.query(
        `SELECT l.id,l.source_id AS "sourceId",l.reference,COALESCE(b.current_condition,l.condition) AS condition,l.condition AS "originalCondition",l.received_grams::text AS "receivedGrams",l.origin,b.location_id AS "locationId",b.grams::text AS grams,b.version FROM lots l JOIN stock_balances b ON (b.business_id,b.lot_id)=(l.business_id,l.id) WHERE l.business_id=$1 AND l.id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],l.id),b.location_id`,
        [actor.businessId,page.ids],
      )
    ).rows;

      return {lots,pages:{lots:page.next}};
    }
    const entriesPage = await pageKeys(db,actor,"entries",query);
    const entries = (
      await db.query(
        `SELECT id,(SELECT l.reference FROM lots l WHERE l.business_id=$1 AND l.id=inventory_entries.lot_id) AS "lotReference",lot_id AS "lotId",location_id AS "locationId",kind,delta_grams::text AS "deltaGrams",reason,recorded_at AS "recordedAt" FROM inventory_entries WHERE business_id=$1 AND id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],id)`,
        [actor.businessId,entriesPage.ids],
      )
    ).rows;
    if((query as {list?:string})?.list==="entries"){
      return {entries,pages:{entries:entriesPage.next}};
    }
    const sources = (
      await db.query(
        `SELECT s.id,s.name,s.version,s.opening_documented AS "openingDocumented",t.total_grams AS "totalGrams",t.known_grams AS "knownGrams",(SELECT count(*)::int FROM product_source_bindings p WHERE p.business_id=s.business_id AND p.source_id=s.id) AS "productCount" FROM stock_sources s JOIN inventory_source_totals t ON (t.business_id,t.id)=(s.business_id,s.id) WHERE s.business_id=$1 ORDER BY s.name_key`,
        [actor.businessId],
      )
    ).rows;
    const locations = (
      await db.query(
        "SELECT id,name FROM locations WHERE business_id=$1 ORDER BY name_key",
        [actor.businessId],
      )
    ).rows;
    const lots = mode.view==="summary"?[]:(
      await db.query(
        `SELECT l.id,l.source_id AS "sourceId",l.reference,COALESCE(b.current_condition,l.condition) AS condition,l.condition AS "originalCondition",l.received_grams::text AS "receivedGrams",l.origin,b.location_id AS "locationId",b.grams::text AS grams,b.version FROM lots l JOIN stock_balances b ON (b.business_id,b.lot_id)=(l.business_id,l.id) WHERE l.business_id=$1 AND ($2::uuid IS NULL OR l.source_id=$2) ORDER BY l.recorded_at,l.id,b.location_id`,
        [actor.businessId,mode.view==="selection"?uuid((query as {source:string}).source):null],
      )
    ).rows;
    const products = (
      await db.query(
        `SELECT p.id,p.name,(SELECT name FROM catalog_groups WHERE business_id=p.business_id AND id=p.group_id) AS family,p.active,CASE WHEN m.role='admin' THEN ARRAY(SELECT alias FROM product_aliases WHERE business_id=p.business_id AND product_id=p.id) END AS aliases,p.binding_version AS "bindingVersion",COALESCE((SELECT json_agg(b.source_id ORDER BY b.source_id) FROM product_source_bindings b WHERE b.business_id=p.business_id AND b.product_id=p.id),'[]') AS "sourceIds" FROM products p JOIN memberships m ON m.business_id=p.business_id AND m.user_id=$2 WHERE p.business_id=$1 AND p.sale_unit='kg' AND (m.role='admin' OR p.active) ORDER BY p.name_key`,
        [actor.businessId, actor.userId],
      )
    ).rows;
    const origin=await saleOrigins(db,actor.businessId);
    for(const p of products){
      const src=origin(p.name,p.family,p.sourceIds,p.bindingVersion);
      if(src&&!p.sourceIds.includes(src.id)){
        for(const source of sources){
          if(p.sourceIds.includes(source.id))source.productCount--;
          if(source.id===src.id)source.productCount++;
        }
        p.sourceIds=[src.id];
      }
    }
    const openings = (
      await db.query(
        `SELECT source_id AS "sourceId",reference,observed_on::text AS "observedOn",reason,recorded_at AS "recordedAt" FROM inventory_openings WHERE business_id=$1 ORDER BY recorded_at`,
        [actor.businessId],
      )
    ).rows;
    const counted=(await db.query(`SELECT p.id,p.name,p.version,l.location,l.condition,
      s.pieces IS NOT NULL AS opened,coalesce(sum(l.pieces),s.pieces)::text AS pieces
      FROM products p JOIN memberships m ON m.business_id=p.business_id AND m.user_id=$2
      JOIN piece_stock_status s ON (p.business_id,p.id)=(s.business_id,s.product_id)
      LEFT JOIN piece_stock_detail l ON (p.business_id,p.id)=(l.business_id,l.product_id)
      WHERE p.business_id=$1 AND p.sale_unit='piece' AND (m.role='admin' OR p.active)
      GROUP BY p.id,p.name,p.version,l.location,l.condition,s.pieces ORDER BY p.name,l.location,l.condition`,
      [actor.businessId,actor.userId])).rows;
    const details = mode.view !== "summary" && mode.view !== "selection";
    // Opening lines outlive the current stock, including an explicit count of
    // zero. Compare them when resuming an import rather than today's balances.
    const pieceOpenings = details ? (await db.query(`SELECT o.result->>'productId' AS "productId",
        o.result->>'date' AS date,o.result->>'reference' AS reference,o.result->'lines' AS lines
      FROM operations o JOIN memberships m ON m.business_id=o.business_id AND m.user_id=$2
      WHERE o.business_id=$1 AND m.role='admin' AND o.command_type='piece.opening'
      ORDER BY o.recorded_at,o.operation_id`,[actor.businessId,actor.userId])).rows : [];
    const pieceLots = details ? (await db.query(`SELECT l.id,l.product_id AS "productId",l.name,
      l.location_id AS "locationId",l.location,l.reference,l.pieces,l.condition,l.version,l.parent_id AS "parentId"
      FROM piece_stock_detail l JOIN memberships m ON m.business_id=l.business_id AND m.user_id=$2
      WHERE l.business_id=$1 AND m.role='admin' ORDER BY l.name,l.location,l.recorded_at,l.id`,
      [actor.businessId,actor.userId])).rows : [];
    const pieceCounts = details ? (await db.query(`SELECT c.result, EXISTS (
        SELECT FROM operations o WHERE o.business_id=c.business_id AND o.command_type='piece.adjust'
          AND o.result->>'countId'=c.operation_id::text) AS adjusted
      FROM operations c JOIN memberships m ON m.business_id=c.business_id AND m.user_id=$2
      WHERE c.business_id=$1 AND m.role='admin' AND c.command_type='piece.count'
      ORDER BY c.recorded_at DESC`, [actor.businessId, actor.userId])).rows.map(r=>({...r.result,adjusted:r.adjusted})) : [];
    const synthetic =
      (await db.query("SELECT purpose FROM database_identity WHERE singleton"))
        .rows[0]?.purpose === "demo";
    return {
      pages:{entries:entriesPage.next},
      counted,
      pieceOpenings,
      pieceLots,
      pieceCounts,
      sources,
      locations,
      lots,
      products,
      openings,
      entries,
      synthetic,
      knownGrams: sources
        .reduce((n, s) => n + BigInt(s.knownGrams), 0n)
        .toString(),
      totalGrams:
        sources.length && sources.every((s) => s.totalGrams !== null)
          ? sources.reduce((n, s) => n + BigInt(s.totalGrams), 0n).toString()
          : null,
    };
  })
}

// Purely validates a selection against current authorized sources and balances. No reservation or debit.
export async function previewSelection(
  pool: pg.Pool,
  actor: Actor,
  input: Json,
) {
  const p = object(input, [
    "productId",
    "sourceId",
    "grams",
    "bindingVersion",
    "allocations",
  ]);
  const productId = id(p.productId!),
    sourceId = id(p.sourceId!),
    required = amount(p.grams!, true);
  if (
    !Number.isSafeInteger(p.bindingVersion) ||
    typeof p.bindingVersion !== "number" ||
    p.bindingVersion < 1 ||
    !Array.isArray(p.allocations) ||
    !p.allocations.length ||
    p.allocations.length > 100
  )
    throw new OperationError("INVALID_REQUEST", 400);
  const parts = p.allocations.map((v) => {
    const l = object(v, ["lotId", "locationId", "grams", "version"]);
    if (
      typeof l.version !== "number" ||
      !Number.isSafeInteger(l.version) ||
      l.version < 1
    )
      throw new OperationError("INVALID_VERSION", 400);
    return {
      lotId: id(l.lotId!),
      locationId: id(l.locationId!),
      grams: amount(l.grams!, true),
      version: l.version,
    };
  });
  if (
    new Set(parts.map((l) => l.lotId + ":" + l.locationId)).size !==
    parts.length
  )
    throw new OperationError("DUPLICATE_LOT", 400);
  if (parts.reduce((n, l) => n + BigInt(l.grams), 0n) !== BigInt(required))
    throw new OperationError("ALLOCATION_MISMATCH", 400);
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await lockActor(db, actor, undefined, "read");
    const binding = (
      await db.query(
        `SELECT p.binding_version,p.active,p.name,g.name family,
         ARRAY(SELECT source_id FROM product_source_bindings f WHERE (f.business_id,f.product_id)=(p.business_id,p.id)) AS links
         FROM products p JOIN catalog_groups g ON (g.business_id,g.id)=(p.business_id,p.group_id)
         WHERE p.business_id=$1 AND p.id=$2`,
        [actor.businessId, productId],
      )
    ).rows[0];
    if (!binding || !binding.active)
      throw new OperationError("SOURCE_NOT_ALLOWED");
    if (binding.binding_version !== p.bindingVersion)
      throw new OperationError("VERSION_CONFLICT");
    const resolve=await saleOrigins(db,actor.businessId);
    if(resolve(binding.name,binding.family,binding.links,binding.binding_version)?.id!==sourceId){
      if(binding.links.length===1&&binding.links[0]===sourceId)throw new OperationError("OWN_STOCK");
      throw new OperationError("SOURCE_NOT_ALLOWED");
    }
    for (const part of parts) {
      const lot = (
        await db.query(
          "SELECT b.grams,b.version,COALESCE(b.current_condition,l.condition) AS condition FROM stock_balances b JOIN lots l ON (l.business_id,l.id)=(b.business_id,b.lot_id) WHERE b.business_id=$1 AND b.lot_id=$2 AND b.location_id=$3 AND l.source_id=$4",
          [actor.businessId, part.lotId, part.locationId, sourceId],
        )
      ).rows[0];
      if (!lot) throw new OperationError("SOURCE_NOT_ALLOWED");
      if (lot.version !== part.version)
        throw new OperationError("VERSION_CONFLICT");
      if (lot.grams === null || lot.condition === "unknown")
        throw new OperationError("STOCK_UNKNOWN");
      if (BigInt(lot.grams) < BigInt(part.grams))
        throw new OperationError("INSUFFICIENT_STOCK");
    }
    await db.query("COMMIT");
    return {
      valid: true,
      grams: required,
      reserved: false,
      allocations: parts,
    };
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
