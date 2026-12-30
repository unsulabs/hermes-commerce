import { execFile } from "node:child_process";
import { PrivateImages, MAX_IMAGE_BYTES, requireEditable } from "./documents.js";
import {
  OperationError,
  OperationStore,
  canonical,
  lockActor,
  uuid,
} from "./operations.js";
import { randomUUID } from "node:crypto";
import { claim, publish, withDay } from "./readings.js";
import sharp from "sharp";

// A generic table. Every row must explicitly identify the unit.
// Real scale layouts are checked separately by local-ticket.mjs.
function printedRows(text, validate, purchase) {
  const rows = text.split(/\r?\n/).map(s=>s.trim().replace(/\s+/g," ").toUpperCase()).filter(Boolean);
  const total = rows.pop()?.match(/^TOTAL(?:\s*\((\d{1,3})\))?\s+\$?\s*(\d{1,7}[.,]\d{2})$/);
  if (!total || rows.length>110) return null;
  const value = s=>Number(s.replace(/[.,]/,""));
  const lineas = [];
  let numbered;
  for(let row of rows){
    if(purchase&&!lineas.length&&/^(?:COMPRA|FACTURA|PROVEEDOR(?: [\p{L} .-]{1,70})?)$/u.test(row))continue;
    if (!lineas.length && /^(?:TICKET(?: DE VENTA)?|VENTA|ARTICULO CANTIDAD PRECIO IMPORTE|FECHA \d{2}\/\d{2}\/\d{4}|FOLIO [A-Z0-9-]{1,30})$/.test(row))continue;
    const index=row.match(/^(\d{1,3})[.)]? /)
    numbered??=!!index;
    if(!!index!==numbered||index&&Number(index[1])!==lineas.length+1)return null;
    if(index)row=row.slice(index[0].length)
    const cells = row.match(/^([\p{L}][\p{L} .\/-]{0,89}?) (\d{1,7}(?:[.,]\d{3})?)\s*(KG|G|PZAS?|PIEZAS?) \$?\s*(\d{1,7}[.,]\d{2}) \$?\s*(\d{1,7}[.,]\d{2})$/u);
    if(!cells)return null;
    const [,nombre,qty,unit,price,amount]=cells;
    if((unit==="KG")!==/[.,]/.test(qty))return null;
    const quantity=unit.startsWith("P")?{piezas:value(qty),gramos:null}:{gramos:value(qty)};
    lineas.push({nombre,...quantity,precio:value(price),importe:value(amount)});
  }
  if(total[1]&&Number(total[1])!==lineas.length)return null;
  try{return validate({estado:"venta",lineas,total:value(total[2])})}catch{return null}
}

export async function classifyReceipt(text,purpose){
  // Import only pure parsers. Never invoke a legacy reader, a provider or a fallback.
  const {safeSaleContext,inspectSale,recoverScale}=await import(new URL("../../../scripts/field/local-ticket.mjs",import.meta.url).href);
  const {validateTicket}=await import(new URL("../../../scripts/field/ticket.mjs",import.meta.url).href);
  const clean=text.toUpperCase().normalize("NFD").replace(/\p{M}/gu,"");
  const base={provider:"local-tesseract",date:null,issuer:null,reference:null,duplicates:[],overlaps:[],pages:[]};
  const context=purpose==="purchase"?clean.replace(/\b(?:COMPRA|FACTURA|PROVEEDOR)\b/g,""):clean;
  if(!safeSaleContext(context)||/\b(?:RECHAZAD[AO]|DECLINAD[AO]|REEMBOLSO|CONTRASENA|PIN|CVV|IBAN|SWIFT)\b/.test(context))
    return {...base,kind:"restricted",text:""};
  const purchase=purpose==="purchase";
  const unresolved={...base,kind:purchase?"purchase":"uncertain",text};
  if(!text||/\b(?:DESCUENTO|PAGO|CAMBIO|SALDO|PROPINA|DEVOLUCION|IGNORA|INSTRUCCIONES)\b/.test(clean))return unresolved;
  const dates=[...clean.matchAll(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/g)];
  const refs=[...clean.matchAll(/\b(?:FOLIO|OP)\s*[:#.-]?\s*([A-Z0-9-]*\d[A-Z0-9-]*)\b/g)];
  if(dates.length>1||refs.length>1)return unresolved;
  let date=null;
  if(dates.length){
    const [,d,m,y]=dates[0];
    date=y+"-"+m.padStart(2,"0")+"-"+d.padStart(2,"0");
    const parsed=new Date(date+"T00:00:00Z");
    if(!Number.isFinite(+parsed)||!parsed.toISOString().startsWith(date))return unresolved;
  }
  const checked=printedRows(text,validateTicket,purchase)??(purchase?null:
    (inspectSale({kind:"Ticket",duplicates:[],pages:[{content:text,fragments:[]}]})??recoverScale(text)));
  if(checked?.estado!=="venta"||checked.mixed)return unresolved;
  return {...base,text,kind:purchase?"purchase":"sale",date,reference:refs[0]?.[1]??null,lines:checked.lineas,total:checked.total,mixed:false};
}

export async function classifyPages(pages,purpose){
  if(pages.length===1)return classifyReceipt(pages[0],purpose)
  const raw=pages.join("\n")
  const all=await classifyReceipt(raw,purpose)
  if(all.kind==="restricted")return all
  const ambiguous={kind:purpose==="purchase"?"purchase":"uncertain",text:raw,provider:"local-tesseract",
    date:null,issuer:null,reference:null,duplicates:[],overlaps:[],reason:"PAGE_BOUNDARY"}
  const rows=[],overlaps=[]
  for(const [i,page] of pages.entries()){
    const next=page.split(/\r?\n/).map(s=>s.trim().replace(/\s+/g," ")).filter(Boolean)
    if(!next.length||next.length>120||i<pages.length-1&&next.some(s=>/^TOTAL\b/i.test(s)))return ambiguous
    if(i>0){
      let count=Math.min(rows.length,next.length)
      while(count&&next.slice(0,count).some((s,j)=>s!==rows[rows.length-count+j]))count--
      if(count){
        if(count===next.length||!next.slice(0,count).every(s=>/^\d{1,3}[.)]? [^\d]+\d+.*\d[.,]\d{2}$/.test(s)))return ambiguous
        next.splice(0,count)
        overlaps.push({page:i+1,lines:count})
      }
    }
    rows.push(...next)
  }
  const parsed=await classifyReceipt(rows.join("\n"),purpose)
  return {...parsed,overlaps}
}

function recognize(bytes) {
  return new Promise((resolve, reject) => {
    const task = execFile(
      "tesseract",
      ["stdin", "stdout", "-l", "eng", "--psm", "6"],
      {
        timeout: 15000,
        maxBuffer: 65536,
        env: { PATH: process.env.PATH, OMP_THREAD_LIMIT: "1" },
      },
      (error, text) =>
        error
          ? reject(new OperationError("OCR_UNAVAILABLE", 503))
          : resolve(text.trim()),
    );
    task.stdin.on("error", () => {});
    task.stdin.end(bytes);
  });
}

export function commerceMedia(api, pool, purpose, root, secured) {
  const images = root ? new PrivateImages(root) : null;
  function ready() {
    if (!images) throw new OperationError("PRIVATE_MEDIA_REQUIRED", 503);
    return images;
  }
  // Claim and publication lock the actor independently. OCR holds no database locks.
  async function current(a,d,work){
    const db=await pool.connect();
    try{
      await db.query("BEGIN");
      await lockActor(db,a);
      const row=await db.query(`SELECT 1 FROM documents WHERE business_id=$1 AND id=$2
        AND version=$3 AND state='open' AND purpose=$4 AND (owner_id=$5 OR $6='admin')`,
        [a.businessId,d.id,d.version,d.purpose,a.userId,a.role]);
      if(!row.rowCount)throw new OperationError("STALE");
      const result=await work(db);
      await db.query("COMMIT");
      return result;
    }catch(error){
      await db.query("ROLLBACK");
      throw error;
    }finally{db.release()}
  }
  // Only the direct attachment route constructs the command. No model-supplied hashes.
  const store = new OperationStore(pool, purpose, {
    "hc.attachment": {
      roles: ["admin", "cashier"],
      normalize: (p) => p,
      async apply(db, a, c) {
        const p = c.payload;
        if (p.purpose === "purchase" && a.role !== "admin")
          throw new OperationError("FORBIDDEN", 403);
        await ready().get(a.businessId, p.sha256);
        const version=(p.version??1)+1;
        const slot=p.slot??1;
        let pageCount=1;
        if(p.version!==undefined){
          const current=await db.query(`SELECT 1 FROM documents d WHERE business_id=$1 AND id=$2 AND purpose=$3
            AND owner_id=$4 AND state='open' AND version=$5
            FOR UPDATE OF d`,[a.businessId,p.id,p.purpose,a.userId,p.version]);
          if(!current.rowCount)throw new OperationError("STALE");
          await requireEditable(db,a.businessId,p.id);
          const active=(await db.query(`SELECT DISTINCT ON(slot) slot,sha256 FROM document_images
            WHERE business_id=$1 AND document_id=$2 ORDER BY slot,revision DESC`,[a.businessId,p.id])).rows;
          if(slot>active.length+1)throw new OperationError("INVALID_IMAGE_SLOT",400);
          if(active.some(i=>i.slot!==slot&&i.sha256===p.sha256))throw new OperationError("DUPLICATE_PAGE");
          pageCount=Math.max(active.length,slot);
          await db.query("UPDATE documents SET version=$3 WHERE business_id=$1 AND id=$2",[a.businessId,p.id,version]);
        }else{
          const doc = await db.query(
          `INSERT INTO documents(business_id,id,owner_id,purpose,version)
       VALUES($1,$2,$3,$4,2) ON CONFLICT DO NOTHING`,
          [a.businessId, p.id, a.userId, p.purpose],
        );
          if (!doc.rowCount) throw new OperationError("DOCUMENT_EXISTS");
        }
        await db.query(
          `INSERT INTO document_images(business_id,document_id,id,slot,revision,sha256,mime,bytes,width,height,actor_id,operation_id)
       VALUES($1,$2,$3,$11,$10,$4,$5,$6,$7,$8,$9,$3)`,
          [
            a.businessId,
            p.id,
            c.operationId,
            p.sha256,
            p.mime,
            p.bytes,
            p.width,
            p.height,
            a.userId,
            version,
            slot,
          ],
        );
        const result = { id: p.id, imageId: c.operationId, version, slot, pageCount };
        return { result, audit: result };
      },
    },
  });
  api.post(
    "/capture",
    { bodyLimit: 21 * 1024 * 1024 },
    async ({ actor: a, body: p }) => {
      const id = uuid(p?.id),
        op = uuid(p.operationId);
      if (
        p.generation !== a.generation ||
        (p.slot!==undefined&&(!Number.isInteger(p.slot)||p.slot<1||p.slot>5||
          p.slot>1&&(p.version===undefined||!["sale","purchase"].includes(p.purpose)))) ||
        (p.version!==undefined&&(!Number.isSafeInteger(p.version)||p.version<2||p.version>=2147483647)) ||
        !["purchase", "sale", "voucher", "transfer"].includes(p.purpose) ||
        typeof p.data !== "string" ||
        p.data.length > (MAX_IMAGE_BYTES * 4) / 3
      )
        throw new OperationError("INVALID_ATTACHMENT", 400);
      if (p.purpose === "purchase" && a.role !== "admin")
        throw new OperationError("FORBIDDEN", 403);
      const bytes = Buffer.from(p.data, "base64");
      if (bytes.toString("base64") !== p.data)
        throw new OperationError("INVALID_IMAGE", 422);
      const payload = {
        id,
        purpose: p.purpose,
        ...(p.version!==undefined?{version:p.version}:{}),
        ...(p.slot!==undefined?{slot:p.slot}:{}),
        ...(await ready().inspect(bytes, p.mime)),
      };
      const command = {
        type: "hc.attachment",
        operationId: op,
        generation: a.generation,
        payload,
        expectedVersions: {},
      };
      const decisionId = await secured(a, async (db) => {
        await db.query(
          `INSERT INTO hc_drafts(id,business_id,user_id,operation_id,generation,token_hash,body,summary)
       VALUES($1,$2,$3,$4,$5,$6,$7,'Private attachment') ON CONFLICT DO NOTHING`,
          [
            randomUUID(),
            a.businessId,
            a.userId,
            op,
            a.generation,
            a.commerceTokenHash,
            canonical(command),
          ],
        );
        const {
          rows: [d],
        } = await db.query(
          "SELECT id FROM hc_drafts WHERE business_id=$1 AND operation_id=$2 AND token_hash=$3 AND body=$4::jsonb",
          [a.businessId, op, a.commerceTokenHash, canonical(command)],
        );
        if (!d) throw new OperationError("IDEMPOTENCY_CONFLICT");
        return d.id;
      });
      await ready().put(a.businessId, payload.sha256, bytes);
      return store.execute(
        { ...a, decisionId },
        { ...command, recoveryGeneration: a.generation },
      );
    },
  );
  api.get("/documents", ({ actor: a }) =>
    secured(a, async (db) => ({
      documents: (
        await db.query(
          `SELECT id,purpose,version,state,created_at AS "createdAt",ticket_date::text AS "ticketDate",
     (SELECT count(DISTINCT slot)::int FROM document_images i WHERE i.business_id=d.business_id AND i.document_id=d.id) AS "pageCount" FROM documents d
   WHERE business_id=$1 AND ($2='admin' OR (owner_id=$3 AND purpose NOT IN ('archive','purchase'))) ORDER BY created_at DESC LIMIT 100`,
          [a.businessId, a.role, a.userId],
        )
      ).rows,
    })),
  );
  const original = (a, id, slot=1) =>
    secured(a, async (db) => {
      if(!Number.isInteger(slot)||slot<1||slot>5)throw new OperationError("INVALID_IMAGE_SLOT",400);
      const {
        rows: [d],
      } = await db.query(
        `SELECT d.id,d.version,d.purpose,d.ticket_date::text AS "ticketDate",i.mime,i.sha256,i.slot,
     (SELECT count(DISTINCT slot)::int FROM document_images x WHERE x.business_id=d.business_id AND x.document_id=d.id) AS "pageCount"
     FROM documents d JOIN document_images i ON i.business_id=d.business_id AND i.document_id=d.id AND i.slot=$5
     WHERE d.business_id=$1 AND d.id=$2 AND d.state='open' AND ($3='admin' OR (d.owner_id=$4 AND d.purpose NOT IN ('archive','purchase')))
     ORDER BY i.revision DESC LIMIT 1`,
        [a.businessId, uuid(id), a.role, a.userId,slot],
      );
      if (!d) throw new OperationError("NOT_FOUND", 404);
      return d;
    });
  api.get("/documents/:id", async ({ actor: a, params,query }) => {
    const { sha256, ...d } = await original(a, params.id,Number(query.slot??1));
    return {
      ...d,
      data: (await ready().get(a.businessId, sha256)).toString("base64"),
    };
  });
  api.post(
    "/recognize",
    { config: { rateLimit: { max: 10, timeWindow: 60000 } } },
    async ({ actor: a, body }) => {
      const d = await original(a, body?.id);
      if (d.version !== body.version) throw new OperationError("STALE");
      if (!["sale", "purchase"].includes(d.purpose))
        throw new OperationError("PROOF_PRIVATE", 403);
      if(d.purpose==="purchase"&&a.role!=="admin")throw new OperationError("FORBIDDEN",403);
      const {task,result}=await current(a,d,db=>claim(db,a,d.id,d.version,d.purpose));
      let parsed;
      if(task){
        try{
          if(task.images.length!==d.pageCount||task.images[0].sha256!==d.sha256)
            throw new OperationError("STALE");
          const pages=[];
          for(const {sha256} of task.images){
            const image=await ready().get(a.businessId,sha256);
            const normalized=await sharp(image,{limitInputPixels:40000000}).rotate()
              .resize({width:3000,height:3000,fit:"inside",withoutEnlargement:true}).flatten({background:"white"}).png().toBuffer();
            pages.push(await recognize(normalized));
          }
          parsed=await classifyPages(pages,d.purpose);
        }catch(error){
          // Release only our own unfinished lease. A later retry can claim the same revision.
          await pool.query(`UPDATE document_readings SET expires_at=clock_timestamp()
            WHERE business_id=$1 AND document_id=$2 AND revision=$3 AND generation=$4 AND lease=$5 AND completed_at IS NULL`,
            [a.businessId,d.id,d.version,task.generation,task.lease]);
          throw error;
        }
      }
      return current(a,d,async db=>{
        const reading=result??await publish(db,a,task,parsed);
        const reviewed=await withDay(db,a.businessId,reading,a.userId);
        const {kind,date,reference,reviewDate,repeated,lines,total,provider}=reviewed;
        return {id:d.id,version:d.version,pageCount:d.pageCount,overlaps:reading.overlaps,text:kind==="restricted"?"":reading.text??"",
          kind,date,reference,reviewDate,repeated,provider,...(lines&&["sale","purchase"].includes(kind)?{lines,total}:{})};
      });
    },
  );
}
