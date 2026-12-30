import type pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { assertDatabase, type DatabasePurpose } from "./database.js";

export class OperationError extends Error {
  constructor(
    public code: string,
    public statusCode = 409,
    public retryable = false,
  ) {
    super(code);
  }
}
export type Json =
  null | boolean | number | string | Json[] | { [key: string]: Json };
export function canonical(value: Json): string {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value))
      throw new OperationError("INVALID_JSON_NUMBER", 400);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    throw new OperationError("INVALID_JSON", 400);
  return (
    "{" +
    Object.keys(value)
      .sort()
      .map((k) => JSON.stringify(k) + ":" + canonical(value[k]!))
      .join(",") +
    "}"
  );
}
export function uuid(value: string) {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    throw new OperationError("INVALID_UUID", 400);
  return value.toLowerCase();
}
export interface Actor {
  businessId: string;
  userId: string;
  sessionId?: string;
  sessionTokenHash?: string;
  commerceTokenHash?: string;
  decisionId?: string;
  commerceRole?: string;
  simulate?: boolean;
}
// A historical workspace may receive opening counts and catalog records only.
// Default-deny new operational commands, including checkout and attachments.
export const setupCommands = [
  "group.create", "group.update", "product.create", "product.update",
  "product.bind-sources", "source.create", "location.create", "catalog.stage",
  "catalog.resolve", "preferences.save", "onboarding.save",
] as const;
const historicalCommands = new Set<string>([...setupCommands, "inventory.opening", "piece.opening"]);
export async function checkCommerceMode(db:pg.PoolClient,businessId:string,type:string){
  if(historicalCommands.has(type))return;
  const {rowCount}=await db.query(
    "SELECT FROM hc_profiles WHERE business_id=$1 AND profile->>'historical'='true'",[businessId]);
  if(rowCount)throw new OperationError("HISTORICAL_ONLY",409);
}
export interface Command {
  operationId: string;
  recoveryGeneration: string;
  type: string;
  payload: Json;
  expectedVersions: Record<string, number>;
}
export interface Effect {
  result: Json;
  audit: Json;
  events?: { type: string; payload: Json }[];
}
export interface Handler {
  roles: readonly ("admin" | "cashier")[];
  // Pure validation/normalization; never performs I/O. Handler is server-owned, not selected from user code.
  normalize(payload: Json): Json;
  apply(client: pg.PoolClient, actor: Actor, command: Command): Promise<Effect>;
}
export async function lockActor(
  client: pg.PoolClient,
  actor: Actor,
  roles?: readonly string[],
  mode: "read" | "write" = "write",
) {
  // Readers may coexist. A write, revocation or recovery still conflicts.
  const lock=mode==="read"?"SHARE":"UPDATE";
  const business = await client.query(
    `SELECT * FROM businesses WHERE id=$1 FOR ${lock}`,
    [uuid(actor.businessId)],
  );
  if (!business.rowCount) throw new OperationError("NOT_FOUND", 404);
  const membership = await client.query(
    `SELECT m.role FROM memberships m JOIN users u ON u.id=m.user_id
    WHERE m.business_id=$1 AND m.user_id=$2 AND m.active AND u.active FOR ${lock} OF m,u`,
    [actor.businessId, uuid(actor.userId)],
  );
  if (
    !membership.rowCount ||
    (roles && !roles.includes(membership.rows[0].role))
  )
    throw new OperationError("FORBIDDEN", 403);
  if (actor.commerceTokenHash) {
    const device = await client.query(
      `SELECT 1 FROM hc_devices WHERE business_id=$1 AND user_id=$2 AND token_hash=$3
       AND generation=$4 AND revoked_at IS NULL FOR SHARE`,
      [actor.businessId, actor.userId, actor.commerceTokenHash, business.rows[0].recovery_generation],
    );
    if (!device.rowCount || actor.commerceRole !== membership.rows[0].role ||
        business.rows[0].recovery_state !== "ready")
      throw new OperationError("ACCESS_REVOKED", 403);
  }
  if (actor.sessionId) {
    const session = await client.query(
      `SELECT id FROM sessions WHERE id=$1 AND business_id=$2 AND user_id=$3 AND token_hash=$4
      AND revoked_at IS NULL AND expires_at>now() AND absolute_expires_at>now() AND recovery_generation=$5 FOR ${lock}`,
      [
        actor.sessionId,
        actor.businessId,
        actor.userId,
        actor.sessionTokenHash,
        business.rows[0].recovery_generation,
      ],
    );
    if (!session.rowCount) throw new OperationError("SESSION_EXPIRED", 401);
  }
  return business.rows[0];
}
// A pane can run on its own or participate in a single /state transaction.
// Its normal lockActor check still runs in both cases.
export async function readSection<T>(
  pool: pg.Pool, snapshot: pg.PoolClient | undefined, read: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  if (snapshot) return read(snapshot)
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const result = await read(client)
    await client.query("COMMIT")
    return result
  } catch (e) {
    await client.query("ROLLBACK")
    throw e
  } finally {
    client.release()
  }
}
export class OperationStore {
  constructor(
    private pool: pg.Pool,
    private purpose: DatabasePurpose,
    private handlers: Readonly<Record<string, Handler>>,
  ) {}
  async execute(actor: Actor, input: Command): Promise<Json> {
    actor = {
      ...actor,
      businessId: uuid(actor.businessId),
      userId: uuid(actor.userId),
    };
    const handler = Object.hasOwn(this.handlers, input.type)
      ? this.handlers[input.type]
      : undefined;
    if (!handler) throw new OperationError("UNKNOWN_COMMAND", 400);
    const command: Command = {
      type: input.type,
      operationId: uuid(input.operationId),
      recoveryGeneration: uuid(input.recoveryGeneration),
      payload: JSON.parse(canonical(handler.normalize(input.payload))) as Json,
      expectedVersions: JSON.parse(canonical(input.expectedVersions)) as Record<
        string,
        number
      >,
    };
    for (const version of Object.values(command.expectedVersions))
      if (!Number.isSafeInteger(version) || version < 1)
        throw new OperationError("INVALID_VERSION", 400);
    const hash = createHash("sha256")
      .update(
        canonical({
          type: command.type,
          payload: command.payload,
          expectedVersions: command.expectedVersions,
        }),
      )
      .digest("hex");
    for (let attempt = 0; attempt < 3; attempt++) {
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        await assertDatabase(client, this.purpose);
        const business = await lockActor(client, actor, handler.roles);
        if (
          business.recovery_generation !== command.recoveryGeneration ||
          business.recovery_state !== "ready"
        )
          throw new OperationError("RECOVERY_REVIEW_REQUIRED");
        const old = await client.query(
          "SELECT request_hash,result,actor_id FROM operations WHERE business_id=$1 AND operation_id=$2",
          [actor.businessId, command.operationId],
        );
        if (old.rowCount) {
          if (old.rows[0].actor_id !== actor.userId)
            throw new OperationError("FORBIDDEN", 403);
          if (old.rows[0].request_hash !== hash)
            throw new OperationError("IDEMPOTENCY_CONFLICT");
          if (actor.simulate) throw new OperationError("ALREADY_RECORDED");
          await client.query("COMMIT");
          return old.rows[0].result;
        }
        if (actor.commerceTokenHash) {
          // A proposal can predate the switch to historical mode. The actor's
          // business lock serializes this check with the onboarding transaction.
          await checkCommerceMode(client,actor.businessId,command.type);
          if ((command.type === "inventory.opening" || command.type === "piece.opening") &&
              command.expectedVersions.profile !== undefined) {
            const {rowCount}=await client.query(
              "SELECT FROM hc_profiles WHERE business_id=$1 AND revision=$2",
              [actor.businessId,command.expectedVersions.profile]);
            if(!rowCount)throw new OperationError("STALE",409);
          }
          const used = await client.query(
            `UPDATE hc_drafts SET used_at=clock_timestamp()
             WHERE id=$1 AND business_id=$2 AND user_id=$3 AND operation_id=$4 AND generation=$5
             AND token_hash=$6 AND expires_at>clock_timestamp() AND used_at IS NULL
             AND body->>'type'=$7 AND body->'payload'=$8::jsonb AND body->'expectedVersions'=$9::jsonb`,
            [actor.decisionId,actor.businessId,actor.userId,command.operationId,command.recoveryGeneration,
             actor.commerceTokenHash,command.type,canonical(input.payload),canonical(input.expectedVersions)],
          );
          if (!used.rowCount) throw new OperationError("DECISION_EXPIRED_OR_INVALID");
        }
        // Effects and their durable receipt are committed together. No pending receipt can escape rollback.
        const effect = await handler.apply(client, actor, command);
        const result = canonical(effect.result);
        await client.query(
          `INSERT INTO operations(business_id,operation_id,actor_id,recovery_generation,command_type,request_hash,result)
          VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [
            actor.businessId,
            command.operationId,
            actor.userId,
            command.recoveryGeneration,
            command.type,
            hash,
            result,
          ],
        );
        if (actor.commerceTokenHash)
          await client.query(
            "INSERT INTO hc_events(business_id,operation_id,generation,actor_id,kind) VALUES($1,$2,$3,$4,$5)",
            [actor.businessId,command.operationId,command.recoveryGeneration,actor.userId,command.type],
          );
        await client.query(
          `INSERT INTO audit_events(id,business_id,operation_id,actor_id,event_type,details) VALUES($1,$2,$3,$4,$5,$6)`,
          [
            randomUUID(),
            actor.businessId,
            command.operationId,
            actor.userId,
            command.type,
            canonical(effect.audit),
          ],
        );
        for (const event of effect.events ?? [])
          await client.query(
            "INSERT INTO outbox_events(id,business_id,operation_id,event_type,payload) VALUES($1,$2,$3,$4,$5)",
            [
              randomUUID(),
              actor.businessId,
              command.operationId,
              event.type,
              canonical(event.payload),
            ],
          );
        if (actor.simulate) {
          // Verify deferred ledger constraints too. A simulation never publishes events.
          await client.query("SET CONSTRAINTS ALL IMMEDIATE");
          await client.query("ROLLBACK");
        } else await client.query("COMMIT");
        return JSON.parse(result) as Json;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        const code = (error as { code?: string }).code;
        if (code === "40P01" || code === "40001") {
          if (attempt === 2)
            throw new OperationError("TRANSACTION_RETRY_REQUIRED", 503, true);
        } else throw error;
      } finally {
        client.release();
      }
    }
    throw new OperationError("TRANSACTION_RETRY_REQUIRED", 503, true);
  }
  async get(actor: Actor, operationId: string): Promise<Json> {
    actor = {
      ...actor,
      businessId: uuid(actor.businessId),
      userId: uuid(actor.userId),
    };
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await assertDatabase(client, this.purpose);
      await lockActor(client, actor);
      const row = await client.query(
        `SELECT o.result FROM operations o JOIN memberships m ON m.business_id=o.business_id AND m.user_id=$3
        WHERE o.business_id=$1 AND o.operation_id=$2 AND (o.actor_id=$3 OR m.role='admin')`,
        [actor.businessId, uuid(operationId), actor.userId],
      );
      if (!row.rowCount) throw new OperationError("NOT_FOUND", 404);
      await client.query("COMMIT");
      return row.rows[0].result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
