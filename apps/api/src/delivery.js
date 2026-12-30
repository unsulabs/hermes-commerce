import { randomUUID } from "node:crypto";
import { readRoutine } from "./routines.js";
import { currentDraft } from "./register.js";
import { OperationError, uuid } from "./operations.js";

// Derive current work from the ledger, independently of notification receipts.
// Never send the ticket text, author, prices or photos to a different operator.
async function exceptions(db, actor) {
  const { rows } = await db.query(
    `WITH latest AS (
      SELECT DISTINCT ON (result->>'draft') result,operation_id,actor_id,recorded_at,command_type
      FROM operations WHERE business_id=$1 AND recovery_generation=$2
        AND command_type IN ('request','saveReview')
      ORDER BY result->>'draft',coalesce((result->>'version')::int,0) DESC,recorded_at DESC,operation_id
    ), tickets AS (
      SELECT d.id AS draft,r.operation_id AS request,r.actor_id,r.recorded_at,
        coalesce((r.result->>'version')::int,0) AS revision,
        jsonb_array_length(coalesce(r.result->'indices','[0]'::jsonb)) AS lines,
        (SELECT count(DISTINCT o.result->>'index')::int FROM operations o
          WHERE o.business_id=$1 AND o.recovery_generation=$2 AND o.command_type='resolve'
          AND o.result->>'request'=r.operation_id::text) AS resolved
      FROM latest r JOIN checkout_drafts d ON d.business_id=$1 AND d.id::text=r.result->>'draft'
      WHERE r.command_type='request' AND ($4='admin' OR r.actor_id=$3) AND ${currentDraft}
        AND NOT EXISTS(SELECT FROM checkout_sales s WHERE s.business_id=$1 AND s.draft_id=d.id)
        AND NOT EXISTS(SELECT FROM checkout_drafts n WHERE n.business_id=$1 AND n.original->>'replaces'=d.id::text)
    )
    SELECT draft,request,revision,lines,lines-resolved AS pending FROM tickets
    WHERE lines>resolved OR actor_id=$3 ORDER BY recorded_at,request`,
    [actor.businessId,actor.generation,actor.userId,actor.role],
  );
  return rows;
}

// Pull only. A device owns its delivery cursor. Deduplicate locally by operationId.
export function delivery(api, secured) {
  api.post("/inbox/claim", ({ actor: a }) =>
    secured(a, async (db) => {
      const lease = randomUUID();
      const items = (
        await db.query(
          `WITH next AS (
      SELECT e.cursor FROM hc_events e LEFT JOIN hc_delivery d ON d.cursor=e.cursor AND d.token_hash=$1
      JOIN hc_profiles p ON p.business_id=e.business_id
      WHERE e.business_id=$2 AND e.generation=$3 AND (e.actor_id=$4 OR $5='admin')
        AND p.profile->>'alerts'='true' AND d.acknowledged_at IS NULL
        AND (d.cursor IS NULL OR (d.retry_at<=now() AND d.attempt<5))
      ORDER BY e.cursor LIMIT 25
    ), claimed AS (
      INSERT INTO hc_delivery(token_hash,cursor,attempt,lease,retry_at)
        SELECT $1,cursor,1,$6,now()+interval '15 seconds' FROM next
      ON CONFLICT(token_hash,cursor) DO UPDATE SET attempt=hc_delivery.attempt+1,lease=$6,
        retry_at=now()+interval '15 seconds'*power(2,hc_delivery.attempt)
      WHERE hc_delivery.retry_at<=now() AND hc_delivery.acknowledged_at IS NULL AND hc_delivery.attempt<5
      RETURNING cursor,attempt
    ) SELECT cursor::text,attempt,kind,operation_id AS "operationId" FROM claimed JOIN hc_events USING(cursor)
      ORDER BY hc_events.cursor`,
          [
            a.commerceTokenHash,
            a.businessId,
            a.generation,
            a.userId,
            a.role,
            lease,
          ],
        )
      ).rows;
      return { lease, items, generation: a.generation };
    }),
  );
  api.post("/inbox/ack", ({ actor: a, body }) =>
    secured(a, async (db) => {
      if (
        !Array.isArray(body?.operations) ||
        !body.operations.length ||
        body.operations.length > 25
      )
        throw new OperationError("INVALID_ACK", 400);
      const ids = body.operations.map(uuid);
      const r = await db.query(
        `UPDATE hc_delivery d SET acknowledged_at=coalesce(acknowledged_at,now())
      FROM hc_events e WHERE d.cursor=e.cursor AND d.token_hash=$1 AND d.lease=$2 AND e.business_id=$3
      AND e.generation=$4 AND e.operation_id=ANY($5::uuid[])`,
        [
          a.commerceTokenHash,
          uuid(body.lease),
          a.businessId,
          a.generation,
          ids,
        ],
      );
      if (r.rowCount !== ids.length) throw new OperationError("STALE_LEASE");
      return { acknowledged: r.rowCount };
    }),
  );
  api.post("/resume", ({ actor: a, body }) =>
    secured(a, async (db) => {
      const id = randomUUID();
      const r = await db.query(
        `UPDATE hc_drafts d SET token_hash=$4,id=$6
      WHERE business_id=$1 AND user_id=$2 AND generation=$3 AND token_hash<>$4 AND id=$5
      AND expires_at>clock_timestamp() AND used_at IS NULL AND body->>'type'<>'hc.attachment'
      AND EXISTS(SELECT FROM hc_devices s WHERE s.token_hash=d.token_hash AND s.revoked_at IS NULL)`,
        [
          a.businessId,
          a.userId,
          a.generation,
          a.commerceTokenHash,
          uuid(body?.id),
          id,
        ],
      );
      if (!r.rowCount) throw new OperationError("DRAFT_UNAVAILABLE", 409);
      return { id };
    }),
  );
  api.get("/inbox", ({ actor: a }) =>
    secured(a, async (db) => {
      const identity = [
        a.businessId,
        a.userId,
        a.generation,
        a.commerceTokenHash,
      ];
      const drafts = (
        await db.query(
          `SELECT id,body->>'type' AS type,operation_id AS "operationId",expires_at AS "expiresAt"
      FROM hc_drafts WHERE business_id=$1 AND user_id=$2 AND generation=$3 AND token_hash=$4 AND used_at IS NULL
      AND expires_at>now() AND body->>'type'<>'hc.attachment' ORDER BY expires_at DESC LIMIT 30`,
          identity,
        )
      ).rows;
      const failed = (
        await db.query(
          `SELECT count(*)::int AS n FROM hc_delivery d JOIN hc_events e USING(cursor)
      WHERE d.token_hash=$1 AND e.business_id=$2 AND e.generation=$3 AND d.acknowledged_at IS NULL AND d.attempt=5 AND d.retry_at<=now()`,
          [a.commerceTokenHash, a.businessId, a.generation],
        )
      ).rows[0].n;
      const due =
        a.role === "admin"
          ? (
              await db.query(
                `SELECT count(*)::int AS n FROM hc_customers
      WHERE business_id=$1 AND consent AND retired_at IS NULL AND reminder<=(now() AT TIME ZONE 'America/Mexico_City')::date
      AND (retention_until IS NULL OR retention_until>=(now() AT TIME ZONE 'America/Mexico_City')::date)`,
                [a.businessId],
              )
            ).rows[0].n
          : 0;
      const transferable = (
        await db.query(
          `SELECT id,body->>'type' AS type,operation_id AS "operationId",expires_at AS "expiresAt"
        FROM hc_drafts d WHERE business_id=$1 AND user_id=$2 AND generation=$3 AND token_hash<>$4
        AND used_at IS NULL AND expires_at>now() AND body->>'type'<>'hc.attachment'
        AND EXISTS(SELECT FROM hc_devices s WHERE s.token_hash=d.token_hash AND s.revoked_at IS NULL)
        ORDER BY expires_at DESC LIMIT 30`,
          identity,
        )
      ).rows;
      return {
        exceptions: await exceptions(db,a),
        drafts,
        transferable,
        failed,
        due,
        reports: a.role === "admin" ? (await db.query(
          `SELECT business_date::text AS day,version,summary,created_at AS "createdAt"
            FROM hc_daily_reports WHERE business_id=$1 AND generation=$2
            ORDER BY business_date DESC LIMIT 7`,[a.businessId,a.generation])).rows : [],
        routines: await readRoutine(db, a),
      };
    }),
  );
}
