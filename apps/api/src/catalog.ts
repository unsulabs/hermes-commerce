import {pageKeys} from "./pages.js";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import {saleOrigins,explicitOrigins} from "./source-policy.js";
import { compatibleSource, integer, MAX_CENTS } from "@carniceria/domain";
import {
  OperationError,
  uuid,
  lockActor,
  readSection,
  type Actor,
  type Command,
  type Handler,
  type Effect,
  type Json,
} from "./operations.js";

export const nameKey = (value: string) =>
  value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLocaleLowerCase("es")
    .replace(/\s+/g, " ")
    .trim();
function record(value: Json, keys: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== [...keys].sort().join(",")
  )
    throw new OperationError("INVALID_REQUEST", 400);
  return value as Record<string, Json>;
}
function label(value: Json, max = 120) {
  if (
    typeof value !== "string" ||
    value.trim().length < 1 ||
    value.trim().length > max ||
    /[\p{Cc}\p{Cf}]/u.test(value)
  )
    throw new OperationError("INVALID_NAME", 400);
  return value.trim().replace(/\s+/g, " ");
}
function id(value: Json) {
  if (typeof value !== "string") throw new OperationError("INVALID_UUID", 400);
  return uuid(value);
}
function price(value: Json) {
  if (value === null) return null;
  try {
    return integer(value, MAX_CENTS, true).toString();
  } catch {
    throw new OperationError("INVALID_PRICE", 400);
  }
}
function productPayload(value: Json) {
  const withUnit=value&&typeof value==="object"&&"saleUnit" in value;
  const p = record(value, [
    ...(withUnit?["saleUnit","priceCentsPerPiece"]:[]),
    "id",
    "groupId",
    "name",
    "priceCentsPerKg",
    "active",
    "aliases",
    "reason",
  ]);
  if (
    typeof p.active !== "boolean" ||
    !Array.isArray(p.aliases) ||
    p.aliases.length > 20
  )
    throw new OperationError("INVALID_REQUEST", 400);
  const aliases = p.aliases.map((a) => label(a));
  if (new Set(aliases.map(nameKey)).size !== aliases.length)
    throw new OperationError("DUPLICATE_ALIAS", 409);
  if(withUnit&&(p.saleUnit!=="kg"&&p.saleUnit!=="piece"||
    (p.saleUnit==="piece"?p.priceCentsPerKg:p.priceCentsPerPiece)!==null))throw new OperationError("INVALID_PRICE",400);
  return {
    ...(withUnit?{saleUnit:p.saleUnit as string,priceCentsPerPiece:price(p.priceCentsPerPiece!)}:{}),
    id: id(p.id!),
    groupId: id(p.groupId!),
    name: label(p.name!),
    priceCentsPerKg: price(p.priceCentsPerKg!),
    active: p.active,
    aliases,
    reason: label(p.reason!, 300),
  };
}
async function saveProduct(
  client: pg.PoolClient,
  actor: Actor,
  c: Command,
  create: boolean,
) {
  const p = productPayload(c.payload);
  if (
    !(
      await client.query(
        "SELECT id FROM catalog_groups WHERE business_id=$1 AND id=$2",
        [actor.businessId, p.groupId],
      )
    ).rowCount
  )
    throw new OperationError("NOT_FOUND", 404);
  const previous = (
    await client.query(
      "SELECT * FROM products WHERE business_id=$1 AND id=$2 FOR UPDATE",
      [actor.businessId, p.id],
    )
  ).rows[0];
  if (create && previous) throw new OperationError("CATALOG_DUPLICATE");
  if (!create && (!previous || c.expectedVersions.product !== previous.version))
    throw new OperationError(
      previous ? "VERSION_CONFLICT" : "NOT_FOUND",
      previous ? 409 : 404,
    );
  if (
    (
      await client.query(
        "SELECT id FROM products WHERE business_id=$1 AND group_id=$2 AND name_key=$3 AND id<>$4",
        [actor.businessId, p.groupId, nameKey(p.name), p.id],
      )
    ).rowCount
  )
    throw new OperationError("CATALOG_DUPLICATE");
  if(previous&&(p.name!==previous.name||p.groupId!==previous.group_id)){
    const links=await client.query(`SELECT s.name,g.name family FROM product_source_bindings f
      JOIN stock_sources s ON (s.business_id,s.id)=(f.business_id,f.source_id)
      JOIN catalog_groups g ON g.business_id=f.business_id AND g.id=$3
      WHERE f.business_id=$1 AND f.product_id=$2`,[actor.businessId,p.id,p.groupId]);
    if(!(await explicitOrigins(client,actor.businessId))&&links.rows.some(r=>!compatibleSource(p.name,r.family,r.name)))throw new OperationError("SOURCE");
  }
  const version = create ? 1 : previous.version + 1;
  const unit=p.saleUnit??"kg",amount=unit==="piece"?p.priceCentsPerPiece:p.priceCentsPerKg;
  if(previous&&previous.sale_unit!==unit){
    if(!p.saleUnit||previous.binding_version!==1||(await client.query(`SELECT 1 WHERE
      EXISTS(SELECT FROM product_source_bindings WHERE business_id=$1 AND product_id=$2)
      OR EXISTS(SELECT FROM piece_stock_status WHERE business_id=$1 AND product_id=$2 AND pieces IS NOT NULL)
      OR EXISTS(SELECT FROM operations WHERE business_id=$1 AND command_type='order.save'
        AND result->'lines' @> jsonb_build_array(jsonb_build_object('product',$2::uuid)))
      OR EXISTS(SELECT FROM checkout_sales WHERE business_id=$1 AND lines @> jsonb_build_array(jsonb_build_object('product',$2::uuid)))
      OR EXISTS(SELECT FROM stock_sources WHERE business_id=$1 AND name_key=$3)`,
      [actor.businessId,p.id,previous.name_key])).rowCount)throw new OperationError("SOURCE");
  }
  if (create)
    await client.query(
      "INSERT INTO products(business_id,id,group_id,name,name_key,price_cents_per_kg,active,sale_unit,price_cents_per_piece) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [
        actor.businessId,
        p.id,
        p.groupId,
        p.name,
        nameKey(p.name),
        p.priceCentsPerKg,
        p.active,
        unit,p.priceCentsPerPiece??null,
      ],
    );
  else
    await client.query(
      "UPDATE products SET group_id=$3,name=$4,name_key=$5,price_cents_per_kg=$6,active=$7,version=$8,sale_unit=$9,price_cents_per_piece=$10 WHERE business_id=$1 AND id=$2",
      [
        actor.businessId,
        p.id,
        p.groupId,
        p.name,
        nameKey(p.name),
        p.priceCentsPerKg,
        p.active,
        version,
        unit,p.priceCentsPerPiece??null,
      ],
    );
  await client.query(
    "DELETE FROM product_aliases WHERE business_id=$1 AND product_id=$2",
    [actor.businessId, p.id],
  );
  for (const alias of p.aliases)
    await client.query("INSERT INTO product_aliases VALUES($1,$2,$3,$4)", [
      actor.businessId,
      p.id,
      alias,
      nameKey(alias),
    ]);
  if (create || previous.sale_unit!==unit || (previous.price_cents_per_piece??previous.price_cents_per_kg)!==amount)
    await client.query(
      "INSERT INTO product_prices(business_id,id,product_id,product_version,amount_cents,operation_id,actor_id,reason,sale_unit) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [
        actor.businessId,
        randomUUID(),
        p.id,
        version,
        amount,
        c.operationId,
        actor.userId,
        p.reason,
        unit,
      ],
    );
  const groupChange=!create&&previous.group_id!==p.groupId?
    (await client.query(`SELECT a.name AS "fromGroup", b.name AS "toGroup"
      FROM catalog_groups a JOIN catalog_groups b ON a.business_id=b.business_id
      WHERE a.business_id=$1 AND a.id=$2 AND b.id=$3`,[actor.businessId,previous.group_id,p.groupId])).rows[0]:null;
  return {
    result: { id: p.id, version },
    audit: { ...p, previousPrice: create ? null : previous.price_cents_per_kg,groupChange },
    events: [
      { type: "catalog.changed", payload: { productId: p.id, version } },
    ],
  };
}
export const catalogHandlers: Record<string, Handler> = {
  "group.create": {
    roles: ["admin"],
    normalize(v) {
      const p = record(v, ["id", "name"]);
      return { id: id(p.id!), name: label(p.name!, 80) };
    },
    async apply(client, actor, c) {
      const p = c.payload as { id: string; name: string };
      if (
        (
          await client.query(
            "SELECT id FROM catalog_groups WHERE business_id=$1 AND (id=$2 OR name_key=$3)",
            [actor.businessId, p.id, nameKey(p.name)],
          )
        ).rowCount
      )
        throw new OperationError("CATALOG_DUPLICATE");
      await client.query(
        "INSERT INTO catalog_groups(business_id,id,name,name_key) VALUES($1,$2,$3,$4)",
        [actor.businessId, p.id, p.name, nameKey(p.name)],
      );
      return { result: { id: p.id, version: 1 }, audit: p };
    },
  },
  "group.update": {
    roles: ["admin"],
    normalize(v) {
      const p = record(v, ["id", "name"]);
      return { id: id(p.id!), name: label(p.name!, 80) };
    },
    async apply(client, actor, c) {
      const p = c.payload as { id: string; name: string };
      const existing = (
        await client.query(
          "SELECT version FROM catalog_groups WHERE business_id=$1 AND id=$2",
          [actor.businessId, p.id],
        )
      ).rows[0];
      if (!existing) throw new OperationError("NOT_FOUND", 404);
      if (existing.version !== c.expectedVersions.group)
        throw new OperationError("VERSION_CONFLICT");
      if (
        (
          await client.query(
            "SELECT id FROM catalog_groups WHERE business_id=$1 AND name_key=$2 AND id<>$3",
            [actor.businessId, nameKey(p.name), p.id],
          )
        ).rowCount
      )
        throw new OperationError("CATALOG_DUPLICATE");
      await client.query(
        "UPDATE catalog_groups SET name=$3,name_key=$4,version=version+1 WHERE business_id=$1 AND id=$2",
        [actor.businessId, p.id, p.name, nameKey(p.name)],
      );
      return { result: { id: p.id, version: existing.version + 1 }, audit: p };
    },
  },
  "product.create": {
    roles: ["admin"],
    normalize: productPayload,
    apply: (db, a, c) => saveProduct(db, a, c, true),
  },
  "product.update": {
    roles: ["admin"],
    normalize: productPayload,
    apply: (db, a, c) => saveProduct(db, a, c, false),
  },
  "catalog.stage": {
    roles: ["admin"],
    normalize(v) {
      const p = record(v, [
        "sourceLabel",
        "sourceHash",
        "legacyId",
        "name",
        "suggestedGroup",
        "priceCentsPerKg",
        "active",
        "notes",
      ]);
      if (
        typeof p.sourceHash !== "string" ||
        !/^([0-9a-f]{64})$/.test(p.sourceHash) ||
        typeof p.active !== "boolean"
      )
        throw new OperationError("INVALID_REQUEST", 400);
      return {
        sourceLabel: label(p.sourceLabel!, 160),
        sourceHash: p.sourceHash,
        legacyId: label(p.legacyId!, 160),
        name: label(p.name!),
        suggestedGroup: label(p.suggestedGroup!, 80),
        priceCentsPerKg: price(p.priceCentsPerKg!),
        active: p.active,
        notes: label(p.notes!, 500),
      };
    },
    async apply(client, actor, c) {
      const p = c.payload as Record<string, Json>;
      const existing = (
        await client.query(
          "SELECT id FROM catalog_candidates WHERE business_id=$1 AND source_hash=$2 AND legacy_id=$3",
          [actor.businessId, p.sourceHash, p.legacyId],
        )
      ).rows[0];
      if (existing) throw new OperationError("CANDIDATE_ALREADY_STAGED");
      const candidate = randomUUID();
      await client.query(
        "INSERT INTO catalog_candidates(business_id,id,source_label,source_hash,legacy_id,name,suggested_group,price_cents_per_kg,source_active,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [
          actor.businessId,
          candidate,
          p.sourceLabel,
          p.sourceHash,
          p.legacyId,
          p.name,
          p.suggestedGroup,
          p.priceCentsPerKg,
          p.active,
          p.notes,
        ],
      );
      return {
        result: { id: candidate },
        audit: { sourceHash: p.sourceHash!, legacyId: p.legacyId! },
      };
    },
  },
  "catalog.resolve": {
    roles: ["admin"],
    normalize(v) {
      const p = record(v, ["candidateId", "action", "productId", "product"]);
      if (!["create", "link", "skip"].includes(String(p.action)))
        throw new OperationError("INVALID_REQUEST", 400);
      if (
        (p.action === "create" && p.productId !== null) ||
        (p.action !== "create" && p.product !== null) ||
        (p.action === "skip" && p.productId !== null) ||
        (p.action === "link" && p.productId === null)
      )
        throw new OperationError("INVALID_REQUEST", 400);
      return {
        candidateId: id(p.candidateId!),
        action: p.action!,
        productId: p.productId === null ? null : id(p.productId!),
        product: p.action === "create" ? productPayload(p.product!) : null,
      };
    },
    async apply(client, actor, c) {
      const p = c.payload as {
        candidateId: string;
        action: string;
        productId: string | null;
        product: Json;
      };
      const row = (
        await client.query(
          "SELECT * FROM catalog_candidates WHERE business_id=$1 AND id=$2 FOR UPDATE",
          [actor.businessId, p.candidateId],
        )
      ).rows[0];
      if (!row) throw new OperationError("NOT_FOUND", 404);
      if (
        row.status !== "pending" ||
        row.version !== c.expectedVersions.candidate
      )
        throw new OperationError("VERSION_CONFLICT");
      let target = p.productId;
      let events: NonNullable<Effect["events"]> = [];
      if (p.action === "create") {
        const effect = await saveProduct(
          client,
          actor,
          { ...c, payload: p.product },
          true,
        );
        target = (effect.result as { id: string }).id;
        events = effect.events ?? [];
      }
      if (
        p.action === "link" &&
        (!target ||
          !(
            await client.query(
              "SELECT id FROM products WHERE business_id=$1 AND id=$2",
              [actor.businessId, target],
            )
          ).rowCount)
      )
        throw new OperationError("NOT_FOUND", 404);
      if (p.action === "skip") target = null;
      await client.query(
        "UPDATE catalog_candidates SET status=$3,product_id=$4,version=version+1 WHERE business_id=$1 AND id=$2",
        [
          actor.businessId,
          p.candidateId,
          p.action === "skip" ? "skipped" : "accepted",
          target,
        ],
      );
      return {
        events,
        result: {
          id: target,
          candidateId: p.candidateId,
          status: p.action === "skip" ? "skipped" : "accepted",
        },
        audit: {
          candidateId: p.candidateId,
          sourceHash: row.source_hash,
          legacyId: row.legacy_id,
          action: p.action,
          productId: target,
        },
      };
    },
  },
};
export async function readCatalog(pool: pg.Pool, actor: Actor,query:unknown={},snapshot?:pg.PoolClient) {
  return readSection(pool,snapshot,async client=>{
    await lockActor(client, actor, undefined, "read");
    const role = (
      await client.query(
        "SELECT role FROM memberships WHERE business_id=$1 AND user_id=$2",
        [actor.businessId, actor.userId],
      )
    ).rows[0].role;
    const mode=query as {list?:string;view?:string};
    const items=mode.list==="products"?await pageKeys(client,actor,"products",query):null;
    const groups = (
      await client.query(
        "SELECT id,name,version FROM catalog_groups WHERE business_id=$1 ORDER BY name_key",
        [actor.businessId],
      )
    ).rows;
    const products = mode.list==="candidates"?[]:mode.view==="directory"&&!items?
      (await client.query("SELECT id,name,group_id AS \"groupId\",active FROM products WHERE business_id=$1 AND ($2='admin' OR active) ORDER BY name_key",[actor.businessId,role])).rows:(
      await client.query(
        `SELECT p.id,p.group_id AS "groupId",p.name,p.price_cents_per_kg AS "priceCentsPerKg",p.active,p.version,
 p.sale_unit AS "saleUnit",p.price_cents_per_piece AS "priceCentsPerPiece",
 (SELECT pieces::text FROM piece_stock_status WHERE business_id=p.business_id AND product_id=p.id) AS "stockPieces",
 COALESCE((SELECT json_agg(a.alias ORDER BY a.alias_key) FROM product_aliases a WHERE (a.business_id,a.product_id)=(p.business_id,p.id)),'[]') AS aliases,
 p.binding_version,ARRAY(SELECT source_id FROM product_source_bindings WHERE business_id=p.business_id AND product_id=p.id) links
 FROM products p
 WHERE p.business_id=$1 AND ($2='admin' OR p.active) AND ($3::uuid[] IS NULL OR p.id=ANY($3)) ORDER BY array_position($3::uuid[],p.id),p.name_key`,
        [actor.businessId, role,items?.ids??null],
      )
    ).rows;
    if(products.length&&Array.isArray(products[0].links)){
      const resolve=await saleOrigins(client,actor.businessId);
      const family=new Map<string,string>(groups.map(g=>[g.id,g.name]));
      // A blocked binding still describes physical inventory, never saleable grams.
      const physical=new Map((await client.query('SELECT id,name,total_grams::text AS total FROM inventory_source_totals WHERE business_id=$1',[actor.businessId])).rows.map(r=>[r.id,r]));
      const bound=(ids:string[])=>ids.length===1?physical.get(ids[0]):undefined;
      const shared=new Map<string,number>();
      const all=!items?products.filter(p=>p.active&&p.saleUnit!=="piece").map(p=>({...p,group_id:p.groupId})):(await client.query(`SELECT p.name,p.group_id,p.binding_version,
        ARRAY(SELECT source_id FROM product_source_bindings WHERE business_id=p.business_id AND product_id=p.id) links
        FROM products p WHERE p.business_id=$1 AND p.active AND p.sale_unit='kg'`,[actor.businessId])).rows;
      for(const row of all){
        const src=resolve(row.name,family.get(row.group_id)??"",row.links,row.binding_version)??bound(row.links);
        if(src)shared.set(src.id,(shared.get(src.id)??0)+1);
      }
      for(const p of products){
        if(p.saleUnit==="piece"){
          delete p.links;delete p.binding_version;
          Object.assign(p,{sourceNames:[p.name],verifiedGrams:null,stockGrams:null,stockShared:false,stockStatus:p.stockPieces===null?"pending":"known"});
          continue;
        }
        const eligible=resolve(p.name,family.get(p.groupId)??"",p.links,p.binding_version);
        delete p.binding_version;
        const src=eligible??bound(p.links);
        delete p.links;
        p.sourceNames=src?[src.name]:[];
        p.verifiedGrams=eligible?.verified??null;
        p.stockGrams=src?.total??null;
        p.stockStatus=p.stockGrams===null?"pending":"known";
        p.stockShared=!!src&&(shared.get(src.id)??0)>1;
      }
    }
    if(items){
      return {products,pages:{products:items.next}};
    }
    const page=role==="admin"?await pageKeys(client,actor,"candidates",query):{ids:[],next:null};
    const pendingCount=role==="admin"?(await client.query("SELECT count(*)::int AS n FROM catalog_candidates WHERE business_id=$1 AND status='pending'",[actor.businessId])).rows[0].n:0;
    const candidates =
      role === "admin"
        ? (
            await client.query(
              'SELECT id,source_label AS "sourceLabel",source_hash AS "sourceHash",legacy_id AS "legacyId",name,suggested_group AS "suggestedGroup",price_cents_per_kg AS "priceCentsPerKg",source_active AS active,notes,status,product_id AS "productId",version FROM catalog_candidates WHERE business_id=$1 AND id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],id)',
              [actor.businessId,page.ids],
            )
          ).rows
        : [];
    const identity = await client.query(
      "SELECT purpose FROM database_identity WHERE singleton",
    );
    return {
      groups,
      products,
      candidates,pendingCount,pages:{candidates:page.next},
      synthetic: identity.rows[0]?.purpose === "demo",
    };
  })
}
export async function readPrices(
  pool: pg.Pool,
  actor: Actor,
  productId: string,
  query:unknown={},
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockActor(client, actor, undefined, "read");
    if (
      !(
        await client.query(
          "SELECT 1 FROM products p JOIN memberships m ON m.business_id=p.business_id AND m.user_id=$3 WHERE p.business_id=$1 AND p.id=$2 AND (p.active OR m.role='admin')",
          [actor.businessId, uuid(productId), actor.userId],
        )
      ).rowCount
    )
      throw new OperationError("NOT_FOUND", 404);
    const page=await pageKeys(client,actor,"history",{...(query as object),product:productId});
    const history = (
      await client.query(
        'SELECT id,product_version AS version,amount_cents AS "amountCents",sale_unit AS "saleUnit",recorded_at AS "recordedAt",reason FROM product_prices WHERE business_id=$1 AND product_id=$2 AND id=ANY($3::uuid[]) ORDER BY array_position($3::uuid[],id)',
        [actor.businessId, productId,page.ids],
      )
    ).rows;
    const changes=(await client.query(`SELECT a.id,a.recorded_at AS at,a.details->>'reason' AS reason,
      a.details->'groupChange'->>'fromGroup' AS "fromGroup",a.details->'groupChange'->>'toGroup' AS "toGroup"
      FROM audit_events a JOIN memberships m ON m.business_id=a.business_id AND m.user_id=$3
      WHERE a.business_id=$1 AND m.role='admin' AND a.event_type='product.update'
        AND a.details->>'id'=$2 AND a.details->'groupChange'->>'fromGroup' IS NOT NULL
      ORDER BY a.recorded_at DESC,a.id DESC LIMIT 20`,[actor.businessId,productId,actor.userId])).rows;
    await client.query("COMMIT");
    return { history,changes,pages:{history:page.next} };
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}
