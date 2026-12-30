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
const weight = (v: Json, positive = true) => {
  try {
    return integer(v, MAX_GRAMS, positive).toString();
  } catch {
    throw new OperationError("INVALID_WEIGHT", 400);
  }
};
type Input = {
  lotId: string;
  locationId: string;
  grams: string;
  version: number;
};
type Output = {
  id: string;
  sourceId: string;
  locationId: string;
  reference: string;
  condition: string;
  grams: string;
};
type Payload = {
  id: string;
  reference: string;
  performedOn: string;
  reason: string;
  lossGrams: string;
  lossReason: string;
  inputs: Input[];
  outputs: Output[];
};
export const transformationHandlers: Record<string, Handler> = {
  "transform.confirm": {
    roles: ["admin"],
    normalize(value) {
      const p = object(value, [
        "id",
        "reference",
        "performedOn",
        "reason",
        "lossGrams",
        "lossReason",
        "inputs",
        "outputs",
      ]);
      const performedOn = text(p.performedOn!, 10);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(performedOn) ||
        performedOn.startsWith("0000-") ||
        !Number.isFinite(Date.parse(performedOn)) ||
        new Date(performedOn).toISOString().slice(0, 10) !== performedOn
      )
        throw new OperationError("INVALID_DATE", 400);
      if (
        !Array.isArray(p.inputs) ||
        !p.inputs.length ||
        p.inputs.length > 100 ||
        !Array.isArray(p.outputs) ||
        !p.outputs.length ||
        p.outputs.length > 100
      )
        throw new OperationError("INVALID_REQUEST", 400);
      // Several rows may refer to the same physical balance. Validate their combined consumption.
      const combined = new Map<string, Input>();
      for (const value of p.inputs) {
        const l = object(value, ["lotId", "locationId", "grams", "version"]);
        const lotId = id(l.lotId!),
          locationId = id(l.locationId!),
          grams = weight(l.grams!);
        if (
          typeof l.version !== "number" ||
          !Number.isSafeInteger(l.version) ||
          l.version < 1
        )
          throw new OperationError("INVALID_VERSION", 400);
        const key = lotId + ":" + locationId,
          old = combined.get(key);
        if (old && old.version !== l.version)
          throw new OperationError("VERSION_CONFLICT");
        combined.set(key, {
          lotId,
          locationId,
          grams: weight((BigInt(old?.grams ?? "0") + BigInt(grams)).toString()),
          version: l.version,
        });
      }
      const inputs = [...combined.values()].sort((a, b) =>
        (a.lotId + a.locationId).localeCompare(b.lotId + b.locationId),
      );
      const outputs = p.outputs.map((value) => {
        const l = object(value, [
          "id",
          "sourceId",
          "locationId",
          "reference",
          "condition",
          "grams",
        ]);
        if (
          typeof l.condition !== "string" ||
          !["ambient", "fresh", "chilled", "frozen"].includes(l.condition)
        )
          throw new OperationError("INVALID_CONDITION", 400);
        return {
          id: id(l.id!),
          sourceId: id(l.sourceId!),
          locationId: id(l.locationId!),
          reference: text(l.reference!),
          condition: l.condition,
          grams: weight(l.grams!),
        };
      });
      if (
        new Set(outputs.map((l) => l.id)).size !== outputs.length ||
        new Set(outputs.map((l) => l.sourceId + ":" + nameKey(l.reference)))
          .size !== outputs.length
      )
        throw new OperationError("DUPLICATE_LOT", 400);
      const lossGrams = weight(p.lossGrams!, false);
      if (typeof p.lossReason !== "string")
        throw new OperationError("INVALID_REQUEST", 400);
      const lossReason = p.lossReason.trim() ? text(p.lossReason, 500) : "";
      if (BigInt(lossGrams) > 0n && !lossReason)
        throw new OperationError("LOSS_REASON_REQUIRED", 400);
      if (
        inputs.reduce((n, l) => n + BigInt(l.grams), 0n) !==
        outputs.reduce((n, l) => n + BigInt(l.grams), BigInt(lossGrams))
      )
        throw new OperationError("MASS_BALANCE_MISMATCH", 400);
      return {
        id: id(p.id!),
        reference: text(p.reference!),
        performedOn,
        reason: text(p.reason!, 500),
        lossGrams,
        lossReason,
        inputs,
        outputs,
      };
    },
    async apply(db, a, c) {
      const p = c.payload as unknown as Payload;
      if (
        (
          await db.query(
            "SELECT 1 FROM transformations WHERE business_id=$1 AND (id=$2 OR reference_key=$3)",
            [a.businessId, p.id, nameKey(p.reference)],
          )
        ).rowCount
      )
        throw new OperationError("TRANSFORMATION_ALREADY_RECORDED");
      const inputSnapshots: Json[] = [],
        outputSnapshots: Json[] = [],
        sources = new Set<string>();
      for (const l of p.inputs) {
        const row = (
          await db.query(
            `SELECT b.grams::text,b.version,COALESCE(b.current_condition,l.condition) AS condition,l.reference,l.source_id,s.name AS source_name,x.name AS location_name FROM stock_balances b JOIN lots l ON (l.business_id,l.id)=(b.business_id,b.lot_id) JOIN stock_sources s ON (s.business_id,s.id)=(l.business_id,l.source_id) JOIN locations x ON (x.business_id,x.id)=(b.business_id,b.location_id) WHERE b.business_id=$1 AND b.lot_id=$2 AND b.location_id=$3 FOR UPDATE OF b`,
            [a.businessId, l.lotId, l.locationId],
          )
        ).rows[0];
        if (!row) throw new OperationError("NOT_FOUND", 404);
        if (row.version !== l.version)
          throw new OperationError("VERSION_CONFLICT");
        if (row.grams === null || row.condition === "unknown")
          throw new OperationError("STOCK_UNKNOWN");
        if (BigInt(row.grams) < BigInt(l.grams))
          throw new OperationError("INSUFFICIENT_STOCK");
        sources.add(row.source_id);
        inputSnapshots.push({
          sourceId: row.source_id,
          sourceName: row.source_name,
          locationName: row.location_name,
          reference: row.reference,
          condition: row.condition,
          beforeGrams: row.grams,
          afterGrams: (BigInt(row.grams) - BigInt(l.grams)).toString(),
        });
      }
      for (const l of p.outputs) {
        const s = (
            await db.query(
              "SELECT name,opening_documented FROM stock_sources WHERE business_id=$1 AND id=$2",
              [a.businessId, l.sourceId],
            )
          ).rows[0],
          loc = (
            await db.query(
              "SELECT name FROM locations WHERE business_id=$1 AND id=$2",
              [a.businessId, l.locationId],
            )
          ).rows[0];
        if (!s || !loc) throw new OperationError("NOT_FOUND", 404);
        if (!s.opening_documented)
          throw new OperationError("SOURCE_OPENING_REQUIRED");
        if (
          (
            await db.query(
              "SELECT 1 FROM lots WHERE business_id=$1 AND (id=$2 OR (source_id=$3 AND reference_key=$4))",
              [a.businessId, l.id, l.sourceId, nameKey(l.reference)],
            )
          ).rowCount
        )
          throw new OperationError("DUPLICATE_LOT");
        sources.add(l.sourceId);
        outputSnapshots.push({
          sourceId: l.sourceId,
          sourceName: s.name,
          locationName: loc.name,
          reference: l.reference,
          condition: l.condition,
        });
      }
      const inputGrams = p.inputs
          .reduce((n, l) => n + BigInt(l.grams), 0n)
          .toString(),
        outputGrams = p.outputs
          .reduce((n, l) => n + BigInt(l.grams), 0n)
          .toString();
      await db.query(
        "INSERT INTO transformations(business_id,id,operation_id,reference,reference_key,performed_on,reason,input_grams,output_grams,loss_grams,loss_reason,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
        [
          a.businessId,
          p.id,
          c.operationId,
          p.reference,
          nameKey(p.reference),
          p.performedOn,
          p.reason,
          inputGrams,
          outputGrams,
          p.lossGrams,
          p.lossReason,
          a.userId,
        ],
      );
      for (const [i, l] of p.inputs.entries()) {
        await db.query(
          "UPDATE stock_balances SET grams=grams-$4::bigint,version=version+1 WHERE business_id=$1 AND lot_id=$2 AND location_id=$3",
          [a.businessId, l.lotId, l.locationId, l.grams],
        );
        await db.query(
          "INSERT INTO transformation_inputs VALUES($1,$2,$3,$4,$5,$6)",
          [
            a.businessId,
            p.id,
            l.lotId,
            l.locationId,
            l.grams,
            JSON.stringify(inputSnapshots[i]),
          ],
        );
        await db.query(
          "INSERT INTO inventory_entries(business_id,id,operation_id,lot_id,location_id,kind,delta_grams,reason) VALUES($1,$2,$3,$4,$5,'transformation_input',$6,$7)",
          [
            a.businessId,
            randomUUID(),
            c.operationId,
            l.lotId,
            l.locationId,
            "-" + l.grams,
            p.reason,
          ],
        );
      }
      for (const [i, l] of p.outputs.entries()) {
        await db.query(
          "INSERT INTO lots(business_id,id,source_id,reference,reference_key,condition,received_grams,origin,origin_operation_id) VALUES($1,$2,$3,$4,$5,$6,$7,'production',$8)",
          [
            a.businessId,
            l.id,
            l.sourceId,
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
          "INSERT INTO transformation_outputs VALUES($1,$2,$3,$4,$5,$6)",
          [
            a.businessId,
            p.id,
            l.id,
            l.locationId,
            l.grams,
            JSON.stringify(outputSnapshots[i]),
          ],
        );
        await db.query(
          "INSERT INTO inventory_entries(business_id,id,operation_id,lot_id,location_id,kind,delta_grams,reason) VALUES($1,$2,$3,$4,$5,'transformation_output',$6,$7)",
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
      for (const sourceId of [...sources].sort())
        await db.query(
          "UPDATE stock_sources SET version=version+1 WHERE business_id=$1 AND id=$2",
          [a.businessId, sourceId],
        );
      return {
        result: {
          id: p.id,
          reference: p.reference,
          inputGrams,
          outputGrams,
          lossGrams: p.lossGrams,
        },
        audit: {
          ...(c.payload as Record<string, Json>),
          inputSnapshots,
          outputSnapshots,
        },
        events: [
          {
            type: "inventory.transformed",
            payload: { transformationId: p.id },
          },
        ],
      };
    },
  },
};
export async function readTransformations(pool: pg.Pool, actor: Actor, query:unknown={}) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await lockActor(db, actor, ["admin"], "read");
    const transformationsPage = await pageKeys(db,actor,"transformations",query);
    const rows = (
      await db.query(
        `SELECT t.id,t.reference,t.performed_on::text AS "performedOn",t.reason,t.input_grams::text AS "inputGrams",t.output_grams::text AS "outputGrams",t.loss_grams::text AS "lossGrams",t.loss_reason AS "lossReason",t.recorded_at AS "recordedAt",COALESCE((SELECT json_agg(json_build_object('lotId',i.lot_id,'locationId',i.location_id,'grams',i.grams::text,'snapshot',i.snapshot) ORDER BY i.lot_id,i.location_id) FROM transformation_inputs i WHERE (i.business_id,i.transformation_id)=(t.business_id,t.id)),'[]') AS inputs,COALESCE((SELECT json_agg(json_build_object('lotId',o.lot_id,'locationId',o.location_id,'grams',o.grams::text,'snapshot',o.snapshot) ORDER BY o.lot_id) FROM transformation_outputs o WHERE (o.business_id,o.transformation_id)=(t.business_id,t.id)),'[]') AS outputs FROM transformations t WHERE t.business_id=$1 AND t.id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],t.id)`,
        [actor.businessId,transformationsPage.ids],
      )
    ).rows;
    const recipes = (
      await db.query(
        `SELECT tr.transformation_id, v.recipe_id AS "recipeId",v.version,v.name,v.output_grams::text AS "outputGrams",v.output_source_name AS "outputSourceName",v.instructions,(SELECT json_agg(json_build_object('sourceName',i.source_name,'grams',i.grams::text) ORDER BY i.source_name) FROM recipe_ingredients i WHERE (i.business_id,i.recipe_id,i.version)=(v.business_id,v.recipe_id,v.version)) AS ingredients FROM transformation_recipes tr JOIN recipe_versions v ON (v.business_id,v.recipe_id,v.version)=(tr.business_id,tr.recipe_id,tr.recipe_version) WHERE tr.business_id=$1 AND tr.transformation_id=ANY($2::uuid[])`,
        [actor.businessId,transformationsPage.ids],
      )
    ).rows;
    await db.query("COMMIT");
    return {
      pages:{transformations:transformationsPage.next},
      transformations: rows.map((row) => ({
        ...row,
        recipe: recipes.find((r) => r.transformation_id === row.id) ?? null,
      })),
    };
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
