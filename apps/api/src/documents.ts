import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, link, unlink, readFile } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import sharp from "sharp";
import type pg from "pg";
import {
  OperationError,
  OperationStore,
  lockActor,
  uuid,
  type Actor,
  type Handler,
  type Json,
} from "./operations.js";
export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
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
async function document(db: pg.PoolClient, a: Actor, id: string) {
  const m = (
    await db.query(
      "SELECT role FROM memberships WHERE business_id=$1 AND user_id=$2",
      [a.businessId, a.userId],
    )
  ).rows[0];
  const d = (
    await db.query(
      "SELECT * FROM documents WHERE business_id=$1 AND id=$2 FOR UPDATE",
      [a.businessId, uuid(id)],
    )
  ).rows[0];
  if (
    !d ||
    (m.role !== "admin" &&
      (d.owner_id !== a.userId || d.purpose === "purchase" || d.purpose === "archive"))
  )
    throw new OperationError("NOT_FOUND", 404);
  return d;
}
async function isLinked(db:pg.PoolClient,business:string,id:string){
  const linked=await db.query(`SELECT 1 FROM payable_notes WHERE business_id=$1 AND document_id=$2
    UNION ALL SELECT 1 FROM operations WHERE business_id=$1 AND command_type='archiveTicket' AND result->>'document'=$2::text
    UNION ALL SELECT 1 FROM checkout_sales s JOIN checkout_drafts d ON d.business_id=s.business_id AND d.id=s.draft_id
    WHERE s.business_id=$1 AND d.original->>'document'=$2::text
    UNION ALL SELECT 1 FROM operations o CROSS JOIN LATERAL jsonb_array_elements(
      coalesce(o.result->'settlement'->'evidence',o.result->'linkedEvidence','[]'::jsonb)) ev
    WHERE o.business_id=$1 AND o.command_type IN ('sale','verifyPayment') AND ev->>'id'=$2::text LIMIT 1`,[business,id]);
  return !!linked.rowCount;
}
export async function requireEditable(db:pg.PoolClient,business:string,id:string){
  if(await isLinked(db,business,id))throw new OperationError("DOCUMENT_CLOSED");
}
export const documentHandlers: Record<string, Handler> = {
  "document.create": {
    roles: ["admin", "cashier"],
    normalize(v) {
      const archived=!!v&&typeof v==="object"&&!Array.isArray(v)&&v.purpose==="archive";
      const p = object(v, archived?["id","purpose","ticketDate"]:["id", "purpose"]);
      if(archived){
        const date=String(p.ticketDate);
        if(typeof p.id!=="string"||!/^\d{4}-\d\d-\d\d$/.test(date)||!Number.isFinite(Date.parse(date))||
            new Date(date).toISOString().slice(0,10)!==date)throw new OperationError("INVALID_REQUEST",400);
        return {id:uuid(p.id),purpose:"archive",ticketDate:date};
      }
      if (
        typeof p.id !== "string" ||
        typeof p.purpose !== "string" ||
        !["sale", "purchase", "voucher", "transfer"].includes(p.purpose)
      )
        throw new OperationError("INVALID_REQUEST", 400);
      return { id: uuid(p.id), purpose: p.purpose };
    },
    async apply(db, a, c) {
      const p = c.payload as { id: string; purpose: string;ticketDate?:string };
      if (p.purpose === "purchase"||p.purpose==="archive") await lockActor(db, a, ["admin"]);
      if(p.purpose==="archive"){
        const saved=await db.query(`INSERT INTO documents(business_id,id,owner_id,purpose,ticket_date)
          SELECT $1,$2,$3,'archive',$4::date WHERE $4::date<=(now() AT TIME ZONE 'America/Mexico_City')::date`,
          [a.businessId,p.id,a.userId,p.ticketDate]);
        if(!saved.rowCount)throw new OperationError("INVALID_REQUEST",400);
        return {result:{id:p.id,version:1},audit:c.payload};
      }
      if (
        (
          await db.query(
            "SELECT 1 FROM documents WHERE business_id=$1 AND id=$2",
            [a.businessId, p.id],
          )
        ).rowCount
      )
        throw new OperationError("DOCUMENT_EXISTS");
      await db.query(
        "INSERT INTO documents(business_id,id,owner_id,purpose) VALUES($1,$2,$3,$4)",
        [a.businessId, p.id, a.userId, p.purpose],
      );
      return { result: { id: p.id, version: 1 }, audit: p };
    },
  },
  "document.discard": {
    roles: ["admin", "cashier"],
    normalize(v) {
      const p = object(v, ["id"]);
      if (typeof p.id !== "string")
        throw new OperationError("INVALID_REQUEST", 400);
      return { id: uuid(p.id) };
    },
    async apply(db, a, c) {
      const p = c.payload as { id: string };
      const d = await document(db, a, p.id);
      if (d.version !== c.expectedVersions.document)
        throw new OperationError("VERSION_CONFLICT");
      if (d.state !== "open") throw new OperationError("DOCUMENT_CLOSED");
      await requireEditable(db,a.businessId,p.id);
      await db.query(
        "UPDATE documents SET state='discarded',version=version+1 WHERE business_id=$1 AND id=$2",
        [a.businessId, p.id],
      );
      return {
        result: { id: p.id, version: d.version + 1, state: "discarded" },
        audit: p,
      };
    },
  },
};
export class PrivateImages {
  // Share only the durable write. Each request still checks its own actor,
  // document version, operation key and receipt in OperationStore.
  private readonly writing = new Map<string, Promise<void>>();
  constructor(private root: string) {
    if (!isAbsolute(root)) throw Error("PRIVATE_MEDIA_ROOT must be absolute");
  }
  private path(business: string, sha: string) {
    if (!/^[a-f0-9]{64}$/.test(sha)) throw Error("Invalid object key");
    return join(this.root, uuid(business), sha);
  }
  async inspect(bytes: Buffer, mime: string) {
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES)
      throw new OperationError("IMAGE_TOO_LARGE", 413);
    try {
      const image = sharp(bytes, {
        limitInputPixels: 40_000_000,
        failOn: "warning",
      });
      const meta = await image.metadata();
      const detected = (
        { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" } as Record<
          string,
          string
        >
      )[meta.format ?? ""];
      if (
        !detected ||
        detected !== mime ||
        !meta.width ||
        !meta.height ||
        (meta.pages ?? 1) !== 1 ||
        meta.width * meta.height > 40_000_000
      )
        throw Error();
      await image
        .resize({ width: 1, height: 1, fit: "inside" })
        .raw()
        .toBuffer();
      return {
        sha256: hash(bytes),
        mime: detected,
        bytes: bytes.length,
        width: meta.width,
        height: meta.height,
      };
    } catch {
      throw new OperationError("INVALID_IMAGE", 422);
    }
  }
  async put(business: string, sha: string, bytes: Buffer) {
    const key = this.path(business, sha);
    if (hash(bytes) !== sha) throw new OperationError("INVALID_IMAGE", 422);
    const pending = this.writing.get(key);
    if (pending) return pending;
    const write = this.persist(business, sha, bytes);
    this.writing.set(key, write);
    try {
      await write;
    } finally {
      this.writing.delete(key);
    }
  }
  private async persist(business: string, sha: string, bytes: Buffer) {
    const dest = this.path(business, sha),
      dir = join(this.root, uuid(business));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, ".pending-" + randomUUID());
    const file = await open(temp, "wx", 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      try {
        await link(temp, dest);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const existing = await this.get(business, sha);
      if (existing.length !== bytes.length)
        throw new OperationError("MEDIA_UNAVAILABLE", 503);
      const directory = await open(dir, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } finally {
      await unlink(temp);
    }
  }
  async get(business: string, sha: string,db?:pg.PoolClient) {
    try {
      const bytes = await readFile(this.path(business, sha));
      if (hash(bytes) !== sha) throw Error();
      return bytes;
    } catch {
      throw new OperationError("MEDIA_UNAVAILABLE", 503);
    }
  }
}
