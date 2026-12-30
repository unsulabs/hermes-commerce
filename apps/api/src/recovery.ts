import type pg from "pg";
import { randomUUID } from "node:crypto";
import { assertDatabase, type DatabasePurpose } from "./database.js";
import { lockActor, OperationError, uuid, type Actor } from "./operations.js";
function reference(value: string) {
  if (!value.trim() || value.length > 500)
    throw new OperationError("RECONCILIATION_REFERENCE_REQUIRED", 400);
  return value.trim();
}
// Maintenance-only primitive: invoke against the NEW isolated restore target before opening traffic.
// Not an HTTP endpoint. C24 owns orchestration, external evidence and full object/session/job recovery.
export async function beginRecovery(
  pool: pg.Pool,
  purpose: DatabasePurpose,
  incidentReference: string,
) {
  const incident = reference(incidentReference);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await assertDatabase(client, purpose);
    const rows = await client.query(
      "SELECT id,recovery_generation FROM businesses ORDER BY id FOR UPDATE",
    );
    const generations: Record<string, string> = {};
    for (const row of rows.rows) {
      const generation = randomUUID();
      await client.query("UPDATE sessions SET revoked_at=clock_timestamp() WHERE business_id=$1 AND revoked_at IS NULL",[row.id]);
      // AuthService.login compares the challenge generation under lock and reports recovery explicitly.
      await client.query("UPDATE document_readings SET expires_at=clock_timestamp(),lease=$2 WHERE business_id=$1 AND completed_at IS NULL",[row.id,randomUUID()]);
      await client.query(
        "UPDATE businesses SET recovery_generation=$2,recovery_state='review_required' WHERE id=$1",
        [row.id, generation],
      );
      await client.query(
        "INSERT INTO recovery_reviews(business_id,generation,previous_generation,incident_reference) VALUES($1,$2,$3,$4)",
        [row.id, generation, row.recovery_generation, incident],
      );
      generations[row.id] = generation;
    }
    await client.query("COMMIT");
    return generations;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
export async function acknowledgeRecovery(
  pool: pg.Pool,
  purpose: DatabasePurpose,
  actor: Actor,
  generation: string,
  reconciliationReference: string,
) {
  const ref = reference(reconciliationReference);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await assertDatabase(client, purpose);
    const business = await lockActor(client, actor, ["admin"]);
    if (
      business.recovery_generation !== uuid(generation) ||
      business.recovery_state !== "review_required"
    )
      throw new OperationError("RECOVERY_REVIEW_REQUIRED");
    const review = await client.query(
      `UPDATE recovery_reviews SET reviewed_by=$3,reviewed_at=clock_timestamp(),reconciliation_reference=$4
      WHERE business_id=$1 AND generation=$2 AND reviewed_at IS NULL RETURNING generation`,
      [actor.businessId, generation, actor.userId, ref],
    );
    if (!review.rowCount) throw new OperationError("RECOVERY_REVIEW_REQUIRED");
    await client.query(
      "UPDATE businesses SET recovery_state='ready' WHERE id=$1",
      [actor.businessId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
