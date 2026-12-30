import Fastify from "fastify";
import { commerce } from "@carniceria/contracts";
import { onboardingHandlers, setupFor, setupRoutes, requireSellableProduct, validSectorLabel, cleanSectorLabel } from "./onboarding.js";
import rateLimit from "@fastify/rate-limit";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { databasePool, migrate, assertDatabase, desktopDatabase } from "./database.js";
import {
  OperationStore,
  OperationError,
  checkCommerceMode,
  lockActor,
  canonical,
  uuid,
} from "./operations.js";
import { register } from "./register.js";
import { catalogHandlers, readCatalog } from "./catalog.js";
import { inventoryHandlers, readInventory } from "./inventory.js";
import { purchaseHandlers, readPurchases } from "./purchases.js";
import { orderHandlers, readOrders } from "./orders.js";
import { recipeHandlers, readRecipes } from "./recipes.js";
import {
  stockMovementHandlers,
  readStockMovements,
} from "./stock-movements.js";
import {
  transformationHandlers,
  readTransformations,
} from "./transformations.js";
import { readReport } from "./reports.js";
import { commerceMedia } from "./commerce-media.js";
import { delivery } from "./delivery.js";
import { routineHandlers, scheduleReports } from "./routines.js";
import { registerHandlers, readRegisters } from "./registers.js";
import { operatorHandlers, readOperators } from "./operators.js";
import { customerHandlers, readCustomers } from "./customers.js";

const digest = (s) => createHash("sha256").update(s).digest("hex");
const check = (ok, code = "INVALID", status = 400) => {
  if (!ok) throw new OperationError(code, status);
};
const obj = (x) => x && typeof x === "object" && !Array.isArray(x);
const checkout = new Set(
  "verifyPayment flagSale correctSale open archiveTicket fromReading saveReview capture request resolve move close sale".split(
    " ",
  ),
);
const views = {
  registers: readRegisters,
  customers: readCustomers,
  catalog: readCatalog,
  inventory: readInventory,
  purchases: readPurchases,
  orders: readOrders,
  recipes: readRecipes,
  movements: readStockMovements,
  transformations: readTransformations,
  reports: readReport,
};
const handlers = {
  ...catalogHandlers,
  ...inventoryHandlers,
  ...purchaseHandlers,
  ...orderHandlers,
  ...recipeHandlers,
  ...stockMovementHandlers,
  ...transformationHandlers,
  ...customerHandlers,
  ...registerHandlers,
  ...operatorHandlers,
  ...routineHandlers,
  ...onboardingHandlers,
  "profile.save": {
    roles: ["admin"],
    normalize(p) {
      check(
        obj(p) &&
          Object.keys(p).every((k) =>
            ["name", "sector", "sectorLabel", "tone", "onboarded", "alerts"].includes(k),
          ) &&
          typeof p.name === "string" &&
          p.name.trim() &&
          p.name.length <= 120 &&
          typeof p.sector === "string" && Object.hasOwn(commerce.templates, p.sector) &&
          (p.sectorLabel === undefined || validSectorLabel(p.sectorLabel)) &&
          ["breve", "detallado"].includes(p.tone) &&
          typeof p.alerts === "boolean" &&
          typeof p.onboarded === "boolean" &&
          canonical(p).length <= 4096,
        "INVALID_PROFILE",
      );
      const {sectorLabel,...profile}=p;
      const label=p.sector==="tienda"&&sectorLabel?cleanSectorLabel(sectorLabel):"";
      return { ...profile, ...(label?{sectorLabel:label}:{}), name: p.name.trim() };
    },
    async apply(db, a, c) {
      // Once an expediente exists, require both revisions to avoid silently replacing its choices.
      check(!(await db.query('SELECT FROM hc_onboarding WHERE business_id=$1 LIMIT 1',[a.businessId])).rowCount,
        "USE_ONBOARDING",409);
      if(c.payload.onboarded)await requireSellableProduct(db,a.businessId,c.payload.sector);
      const r = await db.query(
        "UPDATE hc_profiles SET profile=$1,revision=revision+1 WHERE business_id=$2 AND revision=$3 RETURNING revision",
        [c.payload, a.businessId, c.expectedVersions.profile],
      );
      check(r.rowCount, "STALE", 409);
      return { result: r.rows[0], audit: r.rows[0] };
    },
  },
};
async function transaction(pool, fn) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
export async function provision(pool, purpose, instance, token) {
  check(/^[a-f0-9]{64}$/.test(token), "TOKEN_REQUIRED");
  await migrate(pool, purpose);
  await transaction(pool, async (db) => {
    await db.query("LOCK TABLE hc_profiles IN EXCLUSIVE MODE");
    const old = await db.query("SELECT instance FROM hc_profiles");
    if (old.rowCount) {
      check(old.rowCount === 1 && old.rows[0].instance === instance, "INSTANCE_MISMATCH");
      return;
    }
    check(
      !(await db.query("SELECT id FROM businesses LIMIT 1")).rowCount,
      "NONEMPTY_DATABASE",
    );
    const b = randomUUID(),
      u = randomUUID(),
      g = randomUUID();
    await db.query(
      "INSERT INTO businesses(id,name,recovery_generation) VALUES($1,'My business',$2)",
      [b, g],
    );
    await db.query(
      "INSERT INTO users(id,issuer,subject) VALUES($1,'local',$2)",
      [u, randomUUID()],
    );
    await db.query("INSERT INTO memberships VALUES($1,$2,'admin',true,1)", [
      b,
      u,
    ]);
    await db.query(
      "INSERT INTO hc_profiles(business_id,instance,profile) VALUES($1,$2,$3)",
      [
        b,
        instance,
        {
          name: "My business",
          sector: "tienda",
          tone: "breve",
          alerts: false,
          onboarded: false,
        },
      ],
    );
    await db.query(
      "INSERT INTO hc_devices(token_hash,business_id,user_id,generation) VALUES($1,$2,$3,$4)",
      [digest(token), b, u, g],
    );
  });
}

export async function commerceApp(
  pool,
  purpose,
  instance,
  media = process.env.PRIVATE_MEDIA_ROOT,
) {
  await assertDatabase(pool, purpose);
  check(
    (
      await pool.query("SELECT 1 FROM hc_profiles WHERE instance=$1", [
        instance,
      ])
    ).rowCount,
    "INSTANCE_MISMATCH",
  );
  const app = Fastify({ bodyLimit: 131072, requestTimeout: 15000 });
  // The route hook runs after the scoped authentication hook. Every local
  // operator shares loopback, and all credentials for one operator share a budget.
  await app.register(rateLimit, {
    max: 300, timeWindow: 60000,
    keyGenerator: req => req.actor
      ? req.actor.businessId + "/" + req.actor.userId
      : "public/" + req.ip,
  });
  const rejected = app.rateLimit({max:300,timeWindow:60000,keyGenerator:req=>req.ip});
  app.setErrorHandler((err, req, res) => {
    const status = err.statusCode || 500;
    res.code(status).send({
      error:
        status === 429
          ? "RATE_LIMIT"
          : err instanceof OperationError
          ? err.code
          : status >= 500
            ? "SERVICE_ERROR"
            : "INVALID_REQUEST",
    });
  });
  app.get("/health/live", async () => ({ ok: true }));
  const store = new OperationStore(pool, purpose, handlers);
  check(
    canonical([...checkout, ...Object.keys(handlers)].sort()) ===
      canonical([...commerce.proposal.properties.type.enum].sort()),
    "CONTRACT_MISMATCH",
  );
  await app.register(
    async (api) => {
      api.addHook("onRequest", async (req, res) => {
        res.header("Cache-Control", "no-store");
        const deny = async (code,status) => {
          await rejected(req,res);
          throw new OperationError(code,status);
        };
        if(req.headers.origin)return deny("ORIGIN_DENIED",403);
        const token = /^Bearer ([a-f0-9]{64})$/.exec(
          req.headers.authorization || "",
        )?.[1];
        if(!token)return deny("UNAUTHORIZED",401);
        const hash = digest(token);
        const {
          rows: [a],
        } = await pool.query(
          `SELECT d.business_id AS "businessId",d.user_id AS "userId",d.generation,m.role
       FROM hc_devices d JOIN hc_profiles p USING(business_id) JOIN memberships m USING(business_id,user_id)
       JOIN businesses b ON b.id=d.business_id JOIN users u ON u.id=d.user_id
       WHERE p.instance=$1 AND d.token_hash=$2 AND d.revoked_at IS NULL AND m.active AND u.active
       AND b.recovery_generation=d.generation AND b.recovery_state='ready'`,
          [instance, hash],
        );
        if(!a)return deny("UNAUTHORIZED",401);
        req.actor = {
          ...a,
          recoveryGeneration: a.generation,
          commerceTokenHash: hash,
          commerceRole: a.role,
        };
      });
      const secured = (a, fn) =>
        transaction(pool, async (db) => {
          await lockActor(db, a, undefined, "read");
          return fn(db);
        });
      commerceMedia(api, pool, purpose, media, secured);
      const diagnostics=setupRoutes(api,secured,purpose,media);
      delivery(api, secured);
      // Supervisor checks share neither the catalog's request budget nor its payload.
      api.get("/ready", {config:{rateLimit:{
        max:120,timeWindow:60000,groupId:"readiness",keyGenerator:req=>"health/"+req.actor.userId
      }}}, async ({actor:a})=>({businessId:a.businessId,diagnostics:{purpose}}));
      api.get("/state", async ({ actor: a }) => {
        const info = await secured(
          a,
          async (db) => {
            const info=(
              await db.query(
                `SELECT profile,revision,
       (SELECT coalesce(max(cursor),0) FROM hc_events WHERE business_id=$1 AND generation=$2) AS cursor
       FROM hc_profiles WHERE business_id=$1`,
                [a.businessId, a.generation],
              )
            ).rows[0];
            return {
              ...info,...await setupFor(db,a,info.profile),
              catalog:await readCatalog(pool,a,{},db),
              inventory:a.role==="admin"?await readInventory(pool,a,{},db):null,
              checkout:await register(pool,a,a.generation,purpose).read(db),
            };
          },
        );
        return {
          ...info,
          diagnostics:await diagnostics(a),
          protocol: commerce.version,
          template: commerce.templates[info.profile.sector],
          cursor: Number(info.cursor),
          generation: a.generation,
          role: a.role,
          userId: a.userId,
          businessId: a.businessId,
        };
      });
      api.get("/query/:view", async ({ actor: a, params: { view }, query }) => {
        if (view === "history")
          return register(pool, a, a.generation, purpose).history({
            ...query,
            closures: query.closures === "true",
          });
        if (view === "operators") return readOperators(pool, a);
        check(Object.hasOwn(views, view), "UNKNOWN_VIEW");
        return views[view](pool, a, query);
      });
      api.get("/events", async ({ actor: a, query }) => {
        const after = Number(query.after || 0);
        check(Number.isSafeInteger(after) && after >= 0);
        return secured(a, async (db) => ({
          items: (
            await db.query(
              `SELECT cursor::text,generation,
                CASE WHEN $4='admin' OR actor_id=$5 THEN operation_id END AS "operationId",
                CASE WHEN $4='admin' OR actor_id=$5 THEN kind ELSE 'refresh' END AS kind
              FROM hc_events WHERE business_id=$1 AND generation=$2 AND cursor>$3
              ORDER BY hc_events.cursor LIMIT 100`,
              [a.businessId, a.generation, after, a.role, a.userId],
            )
          ).rows,
        }));
      });
      api.post("/prepare", async ({ actor: a, body }) => {
        check(
          obj(body) &&
            Object.keys(body).every((k) =>
              Object.hasOwn(commerce.proposal.properties, k),
            ),
        );
        const {
          type,
          payload,
          expectedVersions = {},
          operationId,
          generation,
        } = body;
        check(uuid(generation) === a.generation, "STALE", 409);
        check(
          typeof type === "string" &&
            obj(payload) &&
            obj(expectedVersions) &&
            Object.values(expectedVersions).every(
              (n) => Number.isSafeInteger(n) && n >= 1,
            ),
        );
        if (checkout.has(type)) {
          check(!Object.keys(expectedVersions).length);
          check(
            a.role === "admin" ||
              !["verifyPayment", "resolve", "correctSale", "archiveTicket"].includes(type),
            "FORBIDDEN",
            403,
          );
        } else {
          check(Object.hasOwn(handlers, type), "UNKNOWN_COMMAND");
          check(handlers[type].roles.includes(a.role), "FORBIDDEN", 403);
          handlers[type].normalize(payload);
        }
        const command = {
          operationId: uuid(operationId),
          type,
          generation: a.generation,
          payload,
          expectedVersions,
        };
        const summary = type + " · " + canonical(payload);
        return secured(a, async (db) => {
          await checkCommerceMode(db,a.businessId,type);
          await db.query(
            `INSERT INTO hc_drafts(id,business_id,user_id,operation_id,generation,token_hash,body,summary)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(business_id,operation_id) DO NOTHING`,
            [
              randomUUID(),
              a.businessId,
              a.userId,
              command.operationId,
              a.generation,
              a.commerceTokenHash,
              canonical(command),
              summary,
            ],
          );
          const {
            rows: [d],
          } = await db.query(
            "SELECT id,body,summary,expires_at FROM hc_drafts WHERE business_id=$1 AND operation_id=$2 AND token_hash=$3",
            [a.businessId, command.operationId, a.commerceTokenHash],
          );
          check(
            d && canonical(d.body) === canonical(command),
            "IDEMPOTENCY_CONFLICT",
            409,
          );
          return { id: d.id, summary: d.summary, expiresAt: d.expires_at };
        });
      });
      const draft = (a, id) =>
        secured(a, async (db) => {
          const {
            rows: [d],
          } = await db.query(
            "SELECT id,body,summary,expires_at FROM hc_drafts WHERE id=$1 AND business_id=$2 AND user_id=$3 AND token_hash=$4 AND generation=$5",
            [
              uuid(id),
              a.businessId,
              a.userId,
              a.commerceTokenHash,
              a.generation,
            ],
          );
          check(d, "NOT_FOUND", 404);
          return {
            ...d.body,
            id: d.id,
            summary: d.summary,
            expiresAt: d.expires_at,
          };
        });
      api.get("/drafts/:id", (req) => draft(req.actor, req.params.id));
      // A revision rotates the decision, never the operation, authority or deadline.
      api.post("/revise", async ({ actor: a, body }) => {
        check(obj(body) && Object.keys(body).length === 2 && obj(body.payload));
        const previous = await draft(a, body.id);
        const { type, payload } = previous;
        const fields = new Map([
          ["open", ["opening"]],
          ["close", ["counted", "explanations"]],
          ["product.create", ["priceCentsPerPiece", "priceCentsPerKg", "reason"]],
          ["product.update", ["priceCentsPerPiece", "priceCentsPerKg", "reason"]],
          ["move", ["delta", "reason", "reference"]],
          ["supplier.pay", ["amount", "reference"]],
          ["verifyPayment", ["amount", "reference"]],
          ["correctSale", ["reason"]],
          ["order.save", ["reference"]],
          ["purchase.receive", ["reference", "total"]],
          ["sale", ["cash", "card", "transfer", "received", "netCash", "netCard", "cashEntry", "roundingConfirmed"]],
        ]);
        check(!previous.retired && fields.has(type), "NOT_EDITABLE", 409);
        const proposed = body.payload;
        const permitted = { ...payload };
        for (const key of fields.get(type)) {
          if (!Object.hasOwn(proposed, key)) continue;
          const v = proposed[key];
          if (key === "cashEntry") {
            check(v === null || (obj(v) && Object.keys(v).every(k =>
              ["net","received","delta","change"].includes(k) && Number.isSafeInteger(v[k]))));
          } else if (["counted","explanations"].includes(key)) {
            check(obj(v) && Object.entries(v).every(([k, entry]) =>
              ["cash","card","transfer"].includes(k) && (key === "counted"
                ? Number.isSafeInteger(entry) || (entry === null && k !== "cash")
                : obj(entry) && Object.keys(entry).length === 2 &&
                  typeof entry.tag === "string" && typeof entry.note === "string")));
            if (key === "counted") check(Object.keys(v).length === 3);
          } else if (key.startsWith("priceCents")) {
            check(v === null || (typeof v === "string" && /^[0-9]+$/.test(v)));
          } else if (["reason","reference"].includes(key)) check(typeof v === "string" || v === null);
          else if (key === "roundingConfirmed") check(typeof v === "boolean");
          else check(Number.isSafeInteger(v) || v === payload[key]);
          permitted[key] = v;
        }
        if (type === "purchase.receive" && Array.isArray(payload.lines)) {
          check(Array.isArray(proposed.lines) && proposed.lines.length === payload.lines.length);
          permitted.lines = payload.lines.map((line,i) => {
            check(obj(proposed.lines[i]) && Number.isSafeInteger(proposed.lines[i].cost));
            return {...line, cost:proposed.lines[i].cost};
          });
        }
        check(canonical(permitted) === canonical(proposed) && canonical(payload) !== canonical(proposed));
        if (!checkout.has(type)) handlers[type].normalize(proposed);
        return secured(a, async db => {
          await checkCommerceMode(db,a.businessId,type);
          const {rows:[updated]} = await db.query(
            `UPDATE hc_drafts SET id=$6, body=jsonb_set(body,'{payload}',$7::jsonb), summary=$8
             WHERE id=$1 AND business_id=$2 AND user_id=$3 AND token_hash=$4 AND generation=$5
               AND used_at IS NULL AND expires_at>clock_timestamp()
             RETURNING id,summary,expires_at AS "expiresAt"`,
            [previous.id,a.businessId,a.userId,a.commerceTokenHash,a.generation,
             randomUUID(),canonical(proposed),type+" · "+canonical(proposed)]);
          check(updated, "DECISION_EXPIRED_OR_INVALID", 409);
          return updated;
        });
      });
      const decide = async ({ actor: a, body }, simulate) => {
        check(obj(body) && Object.keys(body).length === 1);
        const d = await draft(a, body.id);
        if(d.retired){
          check(!simulate,"DRAFT_EXPIRED",409);
          return {result:await store.get(a,d.operationId)};
        }
        const actor = { ...a, decisionId: d.id, simulate };
        const result = checkout.has(d.type)
          ? await register(pool, actor, d.generation, purpose).run(
              d.type,
              d.payload,
              d.operationId,
            )
          : await store.execute(actor, {
              ...d,
              recoveryGeneration: d.generation,
            });
        if (!simulate) return { result };
        const fields = [
          "revision",
          "opening",
          "total",
          "change",
          "cash",
          "card",
          "transfer",
          "balance",
          "amount",
          "pieces",
          "grams",
          "lossGrams",
          "version",
        ];
        return {
          simulated: true,
          type: d.type,
          expiresAt: d.expiresAt,
          impact: {...(d.type==="onboarding.save"?{changes:result.changes,invalidated:result.invalidated,
            affectedProducts:result.affectedProducts}:{}),...Object.fromEntries(
            fields
              .filter((key) => Number.isSafeInteger(result?.[key]))
              .map((key) => [key, result[key]]),
          )},
        };
      };
      api.post("/confirm", (req) => decide(req, false));
      api.post("/simulate", (req) => decide(req, true));
      api.get("/operations/:id", async ({ actor, params }) => {
        try {
          return { result: await store.get(actor, params.id) };
        } catch (e) {
          if (e.code === "NOT_FOUND") return { pending: true };
          throw e;
        }
      });
    },
    { prefix: "/v1/hc" },
  );
  return app;
}

export async function startCommerce() {
  const {
    DATABASE_URL,
    HC_INSTANCE_ID: instance,
    HC_PURPOSE: purpose,
    HC_TOKEN,
    API_HOST,
    API_PORT,
  } = process.env;
  const url = new URL(DATABASE_URL);
  check(
    ["postgresql:", "postgres:"].includes(url.protocol) &&
      ["localhost", ""].includes(url.hostname) &&
      url.searchParams.getAll("host").length === 1 &&
      /^\/(?!\/)[^,\0]+$/.test(url.searchParams.get("host")) &&
      [...url.searchParams.keys()].every((k) => ["host", "port"].includes(k)),
    "UNSAFE_DATABASE_URL",
  );
  check(
    instance && ["demo", "test", "production"].includes(purpose),
    "INVALID_INSTANCE",
  );
  const migrating = process.argv[2] === "migrate";
  const role = migrating ? "hc_owner" : "hc_runtime";
  const { APP_ENV, DATABASE_PURPOSE, PRIVATE_BACKUP_ROOT, PRIVATE_MEDIA_ROOT } = process.env;
  if ([purpose, APP_ENV, DATABASE_PURPOSE].includes("production")) {
    check(purpose === "production" && APP_ENV === purpose && DATABASE_PURPOSE === purpose,
      "DATABASE_PURPOSE_MISMATCH");
    const root = dirname(PRIVATE_BACKUP_ROOT);
    const state = await desktopDatabase(root, instance, url, role);
    check(PRIVATE_BACKUP_ROOT === join(root, "backups") && PRIVATE_MEDIA_ROOT === state.media &&
      Number.isInteger(state.port) && String(state.port) === API_PORT && state.port > 0 && state.port <= 65535 &&
      API_HOST === "127.0.0.1", "INVALID_DESKTOP_CONFIGURATION");
    await state.guard(PRIVATE_BACKUP_ROOT, true);
    await state.guard(state.media, true);
  }
  const pool = databasePool(DATABASE_URL);
  try {
    if (purpose === "production") {
      const {rows:[identity]} = await pool.query(`SELECT current_user AS account,
        inet_server_addr() IS NULL AND current_setting('listen_addresses') = ''
        AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
        AND datdba='hc_owner'::regrole AND
          (current_user='hc_owner' OR (NOT pg_has_role(current_user,'hc_owner','MEMBER')
           AND NOT has_schema_privilege(current_user,'public','CREATE'))) AS isolated
        FROM pg_roles, pg_database WHERE rolname=current_user AND datname=current_database()`);
      check(identity?.account === role && identity.isolated, "UNSAFE_DATABASE_ROLE");
    }
    if (migrating) {
      await provision(pool, purpose, instance, HC_TOKEN);
      await pool.end();
      return;
    }
    check(
      !process.argv[2] && API_HOST === "127.0.0.1" && /^\d+$/.test(API_PORT),
      "LOCAL_ONLY",
    );
    const app = await commerceApp(pool, purpose, instance);
    scheduleReports(app, pool, instance);
    await app.listen({ host: API_HOST, port: Number(API_PORT) });
    const stop = async () => {
      await app.close();
      await pool.end();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (e) {
    await pool.end();
    throw e;
  }
}
