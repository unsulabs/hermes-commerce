import { randomUUID } from "node:crypto";
import { lockActor, OperationError, uuid } from "./operations.js";

export const operatorHandlers = {
  "operator.pair": {
    roles: ["admin"],
    normalize(p) {
      if (typeof p.code !== "string" || !/^[a-f0-9]{64}$/.test(p.code))
        throw new OperationError("INVALID_OPERATOR", 400);
      return { id: uuid(p.id), code: p.code };
    },
    async apply(db, a, c) {
      const r = await db.query(
        `INSERT INTO hc_devices(token_hash,business_id,user_id,generation)
        SELECT $1,business_id,user_id,$4 FROM memberships WHERE business_id=$2 AND user_id=$3
        AND active AND role='cashier' AND version=$5 ON CONFLICT DO NOTHING`,
        [
          c.payload.code,
          a.businessId,
          c.payload.id,
          c.recoveryGeneration,
          c.expectedVersions.operator,
        ],
      );
      if (!r.rowCount) throw new OperationError("DEVICE_OR_OPERATOR_INVALID");
      return { result: { id: c.payload.id }, audit: { id: c.payload.id } };
    },
  },
  "operator.add": {
    roles: ["admin"],
    normalize(p) {
      if (
        typeof p?.name !== "string" ||
        !p.name.trim() ||
        p.name.length > 80 ||
        !/^[a-f0-9]{64}$/.test(p.code)
      )
        throw new OperationError("INVALID_OPERATOR", 400);
      return { name: p.name.trim(), code: p.code };
    },
    async apply(db, a, c) {
      const id = randomUUID();
      await db.query(
        "INSERT INTO users(id,issuer,subject,display_name) VALUES ($1,'local',$2,$3)",
        [id, randomUUID(), c.payload.name],
      );
      const capacity = await db.query(
        `SELECT
       (SELECT count(*) FROM memberships WHERE business_id=$1 AND active AND role='cashier') <
       (SELECT count(*) FROM cash_registers WHERE business_id=$1) AS available`,
        [a.businessId],
      );
      if (!capacity.rows[0].available)
        throw new OperationError("REGISTER_REQUIRED");
      await db.query(
        "INSERT INTO memberships(business_id,user_id,role) VALUES ($1,$2,'cashier')",
        [a.businessId, id],
      );
      const device = await db.query(
        `INSERT INTO hc_devices(token_hash,business_id,user_id,generation) VALUES($1,$2,$3,$4)
       ON CONFLICT DO NOTHING`,
        [c.payload.code, a.businessId, id, c.recoveryGeneration],
      );
      if (!device.rowCount) throw new OperationError("DEVICE_ALREADY_PAIRED");
      return { result: { id, version: 1 }, audit: { id, role: "cashier" } };
    },
  },
  "operator.revoke": {
    roles: ["admin"],
    normalize: (p) => ({ id: uuid(p.id) }),
    async apply(db, a, c) {
      const params = [a.businessId, c.payload.id];
      const op = await db.query(
        `UPDATE memberships SET active=false,version=version+1
       WHERE business_id=$1 AND user_id=$2 AND version=$3 AND role='cashier' AND active`,
        [...params, c.expectedVersions.operator],
      );
      if (!op.rowCount) throw new OperationError("STALE");
      await db.query(
        "UPDATE hc_devices SET revoked_at=now() WHERE business_id=$1 AND user_id=$2 AND revoked_at IS NULL",
        params,
      );
      await db.query(
        "DELETE FROM register_assignments WHERE business_id=$1 AND user_id=$2",
        params,
      );
      return { result: c.payload, audit: c.payload };
    },
  },
};
export async function readOperators(pool, a) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await lockActor(db, a, ["admin"], "read");
    const operators = (
      await db.query(
        `SELECT m.user_id AS id,coalesce(u.display_name,'Titular') AS name,m.active,m.role,m.version
     FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.business_id=$1 ORDER BY name,m.user_id`,
        [a.businessId],
      )
    ).rows;
    await db.query("COMMIT");
    return { operators };
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
