import {pageKeys} from "./pages.js";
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
import { transformationHandlers } from "./transformations.js";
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
function text(v: Json, max = 160, multiline = false) {
  if (
    typeof v !== "string" ||
    !v.trim() ||
    v.trim().length > max ||
    /[\p{Cc}\p{Cf}]/u.test(multiline ? v.replace(/[\n\r\t]/g, "") : v)
  )
    throw new OperationError("INVALID_NAME", 400);
  return v.trim();
}
const id = (v: Json) => uuid(text(v, 36));
function grams(v: Json) {
  try {
    return integer(v, MAX_GRAMS, true).toString();
  } catch {
    throw new OperationError("INVALID_WEIGHT", 400);
  }
}
function version(v: Json) {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1)
    throw new OperationError("INVALID_VERSION", 400);
  return v;
}
export const recipeHandlers: Record<string, Handler> = {
  "recipe.save": {
    roles: ["admin"],
    normalize(value) {
      const p = object(value, [
        "id",
        "name",
        "instructions",
        "reason",
        "outputSourceId",
        "outputGrams",
        "ingredients",
      ]);
      if (
        !Array.isArray(p.ingredients) ||
        !p.ingredients.length ||
        p.ingredients.length > 100
      )
        throw new OperationError("INVALID_REQUEST", 400);
      const ingredients = p.ingredients.map((v) => {
        const i = object(v, ["sourceId", "grams"]);
        return { sourceId: id(i.sourceId!), grams: grams(i.grams!) };
      });
      if (
        new Set(ingredients.map((i) => i.sourceId)).size !== ingredients.length
      )
        throw new OperationError("DUPLICATE_INGREDIENT", 400);
      const outputSourceId = id(p.outputSourceId!),
        outputGrams = grams(p.outputGrams!);
      if (ingredients.some((i) => i.sourceId === outputSourceId))
        throw new OperationError("PREPARED_SOURCE_REQUIRED", 400);
      if (
        BigInt(outputGrams) >
        ingredients.reduce((n, i) => n + BigInt(i.grams), 0n)
      )
        throw new OperationError("RECIPE_YIELD_INVALID", 400);
      return {
        id: id(p.id!),
        name: text(p.name!),
        instructions: text(p.instructions!, 2000, true),
        reason: text(p.reason!, 500),
        outputSourceId,
        outputGrams,
        ingredients,
      };
    },
    async apply(db, a, c) {
      const p = c.payload as unknown as {
        id: string;
        name: string;
        instructions: string;
        reason: string;
        outputSourceId: string;
        outputGrams: string;
        ingredients: { sourceId: string; grams: string }[];
      };
      const current = (
        await db.query(
          "SELECT version FROM recipes WHERE business_id=$1 AND id=$2 FOR UPDATE",
          [a.businessId, p.id],
        )
      ).rows[0];
      if (c.expectedVersions.recipe !== current?.version)
        throw new OperationError("VERSION_CONFLICT");
      if (
        (
          await db.query(
            "SELECT 1 FROM recipes WHERE business_id=$1 AND name_key=$2 AND id<>$3",
            [a.businessId, nameKey(p.name), p.id],
          )
        ).rowCount
      )
        throw new OperationError("RECIPE_DUPLICATE");
      const sources = (
        await db.query(
          "SELECT id,name FROM stock_sources WHERE business_id=$1 AND id=ANY($2::uuid[])",
          [
            a.businessId,
            [p.outputSourceId, ...p.ingredients.map((i) => i.sourceId)],
          ],
        )
      ).rows;
      if (sources.length !== p.ingredients.length + 1)
        throw new OperationError("NOT_FOUND", 404);
      const next = (current?.version ?? 0) + 1;
      await db.query(
        "INSERT INTO recipes(business_id,id,name,name_key,version) VALUES($1,$2,$3,$4,$5) ON CONFLICT(business_id,id) DO UPDATE SET name=EXCLUDED.name,name_key=EXCLUDED.name_key,version=EXCLUDED.version",
        [a.businessId, p.id, p.name, nameKey(p.name), next],
      );
      await db.query(
        "INSERT INTO recipe_versions(business_id,recipe_id,version,name,instructions,reason,output_source_id,output_grams,output_source_name,operation_id,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [
          a.businessId,
          p.id,
          next,
          p.name,
          p.instructions,
          p.reason,
          p.outputSourceId,
          p.outputGrams,
          sources.find((s) => s.id === p.outputSourceId).name,
          c.operationId,
          a.userId,
        ],
      );
      for (const i of p.ingredients)
        await db.query(
          "INSERT INTO recipe_ingredients VALUES($1,$2,$3,$4,$5,$6)",
          [
            a.businessId,
            p.id,
            next,
            i.sourceId,
            i.grams,
            sources.find((s) => s.id === i.sourceId).name,
          ],
        );
      return {
        result: { id: p.id, version: next },
        audit: c.payload,
        events: [
          {
            type: "recipe.versioned",
            payload: { recipeId: p.id, version: next },
          },
        ],
      };
    },
  },
  "prepare.confirm": {
    roles: ["admin"],
    normalize(value) {
      const p = object(value, ["recipeId", "recipeVersion", "transformation"]);
      return {
        recipeId: id(p.recipeId!),
        recipeVersion: version(p.recipeVersion!),
        transformation: transformationHandlers["transform.confirm"]!.normalize(
          p.transformation!,
        ),
      };
    },
    async apply(db, a, c) {
      const p = c.payload as unknown as {
        recipeId: string;
        recipeVersion: number;
        transformation: {
          id: string;
          inputs: { lotId: string }[];
          outputs: { sourceId: string }[];
        };
      };
      const recipe = (
        await db.query(
          "SELECT output_source_id FROM recipe_versions WHERE business_id=$1 AND recipe_id=$2 AND version=$3",
          [a.businessId, p.recipeId, p.recipeVersion],
        )
      ).rows[0];
      if (!recipe) throw new OperationError("NOT_FOUND", 404);
      const expected = (
        await db.query(
          "SELECT source_id FROM recipe_ingredients WHERE business_id=$1 AND recipe_id=$2 AND version=$3",
          [a.businessId, p.recipeId, p.recipeVersion],
        )
      ).rows
        .map((r) => r.source_id)
        .sort();
      const actual = (
        await db.query(
          "SELECT DISTINCT source_id FROM lots WHERE business_id=$1 AND id=ANY($2::uuid[])",
          [a.businessId, p.transformation.inputs.map((i) => i.lotId)],
        )
      ).rows
        .map((r) => r.source_id)
        .sort();
      if (
        expected.join() !== actual.join() ||
        !p.transformation.outputs.some(
          (o) => o.sourceId === recipe.output_source_id,
        )
      )
        throw new OperationError("RECIPE_SOURCES_MISMATCH");
      const effect = await transformationHandlers["transform.confirm"]!.apply(
        db,
        a,
        { ...c, payload: p.transformation as unknown as Json },
      );
      await db.query("INSERT INTO transformation_recipes VALUES($1,$2,$3,$4)", [
        a.businessId,
        p.transformation.id,
        p.recipeId,
        p.recipeVersion,
      ]);
      return {
        ...effect,
        audit: {
          recipeId: p.recipeId,
          recipeVersion: p.recipeVersion,
          transformation: effect.audit,
        },
      };
    },
  },
};
export async function readRecipes(pool: pg.Pool, actor: Actor, query:unknown={}) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await lockActor(db, actor, ["admin"], "read");
    const recipesPage = await pageKeys(db,actor,"recipes",query);
    const recipes = (
      await db.query(
        `SELECT r.id,r.name,r.version, (SELECT json_agg(json_build_object('version',v.version,'name',v.name,'instructions',v.instructions,'reason',v.reason,'outputSourceId',v.output_source_id,'outputSourceName',v.output_source_name,'outputGrams',v.output_grams::text,'recordedAt',v.recorded_at,'ingredients',(SELECT json_agg(json_build_object('sourceId',i.source_id,'sourceName',i.source_name,'grams',i.grams::text) ORDER BY i.source_name) FROM recipe_ingredients i WHERE (i.business_id,i.recipe_id,i.version)=(v.business_id,v.recipe_id,v.version))) ORDER BY v.version DESC) FROM recipe_versions v WHERE (v.business_id,v.recipe_id)=(r.business_id,r.id)) AS versions FROM recipes r WHERE r.business_id=$1 AND r.id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],r.id)`,
        [actor.businessId,recipesPage.ids],
      )
    ).rows;
    await db.query("COMMIT");
    return {
      pages:{recipes:recipesPage.next}, recipes };
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
