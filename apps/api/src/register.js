import {
  OperationStore,
  OperationError,
  canonical,
  lockActor,
  readSection,
  uuid,
} from "./operations.js";
import { catalogHandlers } from "./catalog.js";
import {saleOrigins} from "./source-policy.js";
import {recoverReading} from "./readings.js";
import { validSaleChannel, saleChannels, ownSource, compatibleSource, correctionChoices, identifyTicket, ambiguousCut, canAuthorizeAlias, exactTicketIdentity } from "@carniceria/domain";
import { inventoryHandlers } from "./inventory.js";
import { randomUUID, createHash } from "node:crypto";
const hash = (v) => createHash("sha256").update(canonical(v)).digest("hex");
const ensure = (ok, code = "INVALID") => {
  if (!ok) throw new OperationError(code);
};
const valid = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 1e9;
const key = (s) =>
  s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
const methods = ["cash", "card", "transfer"];
// Keep the audit trail but only resume the current revision of a live document.
export const currentDraft = `(d.original->>'document' IS NULL OR EXISTS(
  SELECT 1 FROM documents doc WHERE doc.business_id=d.business_id
    AND doc.id::text=d.original->>'document' AND doc.state='open' AND doc.purpose='sale'
    AND doc.version::text=d.original->>'revision'))`;
// A payment image belongs to a single sale, including re-uploads under a different document.
async function evidenceFor(q, actor, method, selected) {
  ensure(method==="card"||method==="transfer","EVIDENCE");
  const images=(await q(`SELECT DISTINCT ON(i.slot) i.id,i.sha256
    FROM documents d JOIN document_images i ON i.business_id=d.business_id AND i.document_id=d.id
    JOIN memberships m ON m.business_id=d.business_id AND m.user_id=$5
    WHERE d.business_id=$1 AND d.id=$2 AND d.version=$3 AND d.purpose=$4 AND d.state='open'
    AND (d.owner_id=$5 OR m.role='admin') ORDER BY i.slot,i.revision DESC`,
    selected.id,selected.version,method==="card"?"voucher":"transfer",actor.userId)).rows;
  ensure(images.length,"EVIDENCE");
  ensure(!(await q(`SELECT 1 FROM operations o CROSS JOIN LATERAL
    jsonb_array_elements(coalesce(o.result->'settlement'->'evidence',o.result->'linkedEvidence','[]'::jsonb)) ev
    CROSS JOIN LATERAL jsonb_array_elements(ev->'images') img
    WHERE o.business_id=$1 AND o.command_type IN ('sale','verifyPayment')
      AND (ev->>'id'=$2 OR img->>'sha256'=ANY($3::text[]))`,selected.id,images.map(i=>i.sha256))).rowCount,"EVIDENCE");
  return {method,id:selected.id,version:selected.version,images};
}
// Called only by the supplier payment transaction. The operation ID links both ledgers.
export async function postSupplierCash(db,businessId,operationId,day,amount,reference,userId){
  ensure(valid(amount)&&amount>0&&typeof reference==="string"&&reference.trim(),"MOVEMENT");
  // Legacy internal callers have no drawer selector. Only valid in single-drawer mode.
  if(userId===undefined){
    userId=(await db.query("SELECT user_id FROM register_access WHERE business_id=$1 AND NOT multiple LIMIT 1",[businessId])).rows[0]?.user_id;
    ensure(userId,"REGISTER_UNASSIGNED");
  }
  const s=await state(db,businessId,userId);
  ensure(s.day&&s.day.id===day&&s.totals.cash>=amount,"MOVEMENT");
  ensure(s.day.date===s.day.today,"DAY_EXPIRED");
  await db.query("INSERT INTO register_entries(business_id,operation_id,day_id,delta,reason) VALUES($1,$2,$3,$4,$5)",
    [businessId,operationId,day,-amount,"Pago a proveedor · "+reference.trim().slice(0,120)]);
}
async function saleEvents(q,sale){
  return (await q(`SELECT command_type AS type,result,operation_id AS id,actor_id AS actor,recorded_at AS at
    FROM operations WHERE business_id=$1 AND result->>'sale'=$2
    AND command_type IN ('flagSale','correctSale','verifyPayment') ORDER BY recorded_at,operation_id`,sale)).rows;
}
function adjusted(sale,events){
  const corrections=events.filter(e=>e.type==="correctSale");
  const last=corrections.at(-1)?.result;
  const settlement=last?.settlement??sale.settlement;
  const checks=[];
  for(const method of ["card","transfer"]){
    const expected=settlement?.actual[method]??sale.payments[method];
    if(!expected||last?.voided)continue;
    const verified=events.find(e=>e.type==="verifyPayment"&&e.result.method===method)?.result;
    const document=verified?.linkedEvidence?.[0]?.id??settlement?.evidence?.find(e=>e.method===method)?.id??null;
    checks.push({sale:sale.id,method,expected,document,reference:verified?.reference??null,
      verified:verified?.amount??null,difference:verified?verified.amount-expected:null});
  }
  return {...sale,payments:last?.payments??sale.payments,events,version:events.length,voided:!!last?.voided,settlement,checks};
}
async function ticket(q,id,userId){
  const row=(await q(`SELECT s.id,s.total::int,s.lines,s.day_id,s.recorded_at,o.result AS receipt,
    o.result->'settlement' AS settlement,d.original,r.closed_at,r.reconciliation,
    to_char(r.opened_at AT TIME ZONE 'America/Mexico_City','YYYY-MM-DD') AS day,
    (SELECT jsonb_object_agg(method,amount) FROM checkout_payments p WHERE p.business_id=s.business_id AND p.sale_id=s.id) payments
    FROM checkout_sales s JOIN checkout_drafts d ON d.business_id=s.business_id AND d.id=s.draft_id
    JOIN operations o ON o.business_id=s.business_id AND o.operation_id=s.id
    JOIN register_days r ON r.business_id=s.business_id AND r.id=s.day_id
    WHERE s.business_id=$1 AND s.id=$2 AND EXISTS(SELECT FROM register_access a WHERE a.business_id=r.business_id
      AND a.user_id=$3 AND (a.role='admin' OR a.register_id=r.register_id))`,id,userId)).rows[0];
  ensure(row,"NOT_FOUND");
  const replaced=(await q("SELECT result->>'sale' AS original FROM operations WHERE business_id=$1 AND command_type='correctSale' AND result->>'replacement'=$2",id)).rows[0];
  return {...adjusted(row,await saleEvents(q,id)),replacesSale:replaced?.original};
}
function reason(p){
  ensure(typeof p.reason==="string"&&p.reason.trim().length>=5&&p.reason.length<=200,"REASON");
  return p.reason.trim();
}
async function state(db, b, userId, sale = null) {
  const rows = async (sql,...params) => (await db.query(sql, [b,...params])).rows;
  const [{registerId,multiple}]=await rows('SELECT register_id AS "registerId",multiple FROM register_access WHERE business_id=$1 AND user_id=$2',userId);
  const [day] = await rows(
    "SELECT id,opening::int,to_char(opened_at AT TIME ZONE 'America/Mexico_City','YYYY-MM-DD') AS date,to_char(clock_timestamp() AT TIME ZONE 'America/Mexico_City','YYYY-MM-DD') AS today FROM register_days WHERE business_id=$1 AND register_id=$2 AND closed_at IS NULL",registerId,
  );
  // The sale handler needs current stock and its own review, never past receipts.
  const details = await saleInputs(db,b,rows,sale);
  if(sale)return {day,...details};
  const totals = { cash: day?.opening || 0, card: 0, transfer: 0 };
  const rawSales =
    await rows(`SELECT s.id,s.total::int,s.lines,s.draft_id,s.change_due::int,o.result->'settlement' settlement,
 (SELECT jsonb_object_agg(method,amount) FROM checkout_payments p WHERE p.business_id=s.business_id AND p.sale_id=s.id) payments
 FROM checkout_sales s JOIN operations o ON o.business_id=s.business_id AND o.operation_id=s.id JOIN register_days d ON d.business_id=s.business_id AND d.id=s.day_id
 WHERE s.business_id=$1 AND d.id=$2 ORDER BY s.recorded_at DESC`,day?.id);
  const events=await rows(`SELECT o.command_type AS type,o.result FROM operations o
    JOIN checkout_sales s ON s.business_id=o.business_id AND s.id::text=o.result->>'sale'
    JOIN register_days d ON d.business_id=s.business_id AND d.id=s.day_id
    WHERE o.business_id=$1 AND d.id=$2 AND o.command_type IN ('correctSale','verifyPayment','flagSale')
    ORDER BY o.recorded_at,o.operation_id`,day?.id);
  const sales=rawSales.map(s=>adjusted(s,events.filter(e=>e.result.sale===s.id))).filter(s=>!s.voided);
  const summary = Object.fromEntries(
    methods.map((m) => [
      m,
      { nominal: 0, positive: 0, negative: 0, net: 0, actual: 0 },
    ]),
  );
  for (const sale of sales)
    for (const m of methods) {
      const nominal = sale.payments[m] || 0;
      const actual = sale.settlement?.actual[m] ?? nominal;
      const delta = actual - nominal;
      totals[m] += actual;
      const row = summary[m];
      row.nominal += nominal;
      row.actual += actual;
      row.positive += Math.max(delta, 0);
      row.negative += Math.min(delta, 0);
      row.net += delta;
    }
  const moves = await rows(
    `SELECT e.operation_id id,e.reason,e.delta::int,coalesce(o.result->>'registerMethod','cash') AS method,
     o.result->>'reference' AS reference,o.recorded_at FROM register_entries e
     JOIN register_days d ON e.business_id=d.business_id AND e.day_id=d.id
     JOIN operations o ON o.business_id=e.business_id AND o.operation_id=e.operation_id
     WHERE e.business_id=$1 AND d.id=$2 ORDER BY o.recorded_at DESC,e.operation_id`,day?.id,
  );
  for (const e of moves) totals[e.method] += e.delta;
  const [closed] = await rows(
    "SELECT reconciliation FROM register_days WHERE business_id=$1 AND register_id=$2 AND closed_at IS NOT NULL ORDER BY closed_at DESC LIMIT 1",registerId,
  );
  return {
    registerId,multiple,day: day || null, totals, summary, checks:sales.flatMap(s=>s.checks), sales, moves,
    ...details,
    locations:await rows("SELECT id,name FROM locations WHERE business_id=$1 ORDER BY name"),
    groups:await rows("SELECT id,name FROM catalog_groups WHERE business_id=$1 ORDER BY name"),
    closed: closed?.reconciliation || null,
  };
}
async function saleInputs(db,b,rows,sale){
  // A manual basket without a channel needs only its own product versions and piece lots.
  // Never narrow the shared weight pool or the candidates of a reviewed ticket.
  const selected=sale?.manual===true&&sale.draft===null&&Array.isArray(sale.lines)&&
    sale.lines.length<=100&&sale.lines.every(l=>l?.channel===undefined)
    ?sale.lines.map(l=>uuid(l?.product)):null;
  const stock =
    await rows(`SELECT l.id lot,s.id source,s.name,l.reference,l.origin,coalesce(b.current_condition,l.condition) AS condition,x.name location,b.location_id,b.grams::int,b.version
 FROM stock_balances b JOIN lots l ON l.business_id=b.business_id AND l.id=b.lot_id
 JOIN locations x ON x.business_id=b.business_id AND x.id=b.location_id
 JOIN stock_sources s ON s.business_id=b.business_id AND s.id=l.source_id
 WHERE b.business_id=$1 AND s.opening_documented AND b.grams IS NOT NULL ORDER BY s.id, CASE coalesce(b.current_condition,l.condition) WHEN 'fresh' THEN 0 WHEN 'chilled' THEN 1 ELSE 2 END,l.recorded_at DESC,l.id,x.id`);
  const products =
    await rows(`SELECT p.id,p.name,p.active,p.group_id,g.name family,p.sale_unit AS "saleUnit",coalesce(p.price_cents_per_piece,p.price_cents_per_kg)::float8 price,p.version,p.binding_version,
 ARRAY(SELECT source_id FROM product_source_bindings WHERE business_id=p.business_id AND product_id=p.id) sources,
 ARRAY(SELECT alias FROM product_aliases WHERE business_id=p.business_id AND product_id=p.id) aliases
 FROM products p JOIN catalog_groups g ON g.business_id=p.business_id AND g.id=p.group_id
 WHERE p.business_id=$1 AND ($2::uuid[] IS NULL OR p.id=ANY($2)) ORDER BY p.active DESC,p.name`,selected);
  // A later receipt or production may have created separate stock since binding.
  const resolve=await saleOrigins(db,b);
  const origins=resolve.origins;
  stock.push(...await rows(`SELECT id lot,product_id source,name,reference,condition,location,
    location_id,pieces,version FROM piece_stock_detail
    WHERE business_id=$1 AND ($2::uuid[] IS NULL OR product_id=ANY($2))
    ORDER BY CASE condition WHEN 'fresh' THEN 0 WHEN 'chilled' THEN 1 ELSE 2 END,recorded_at DESC,id`,selected));
  for(const product of products){
    if(product.saleUnit==="piece"){product.sources=[product.id];continue}
    const source=resolve(product.name,product.family,product.sources,product.binding_version);
    product.sources=source?[source.id]:[];
  }
  if(sale?.manual===true&&sale.draft===null)return {origins,stock,products,drafts:[]};
  const drafts = await rows(
    `SELECT id,original,d.created_at AS "createdAt", CASE WHEN original->>'reference' ~ '^0+$' AND original->>'repeated'='true' AND original ? 'document' THEN EXISTS (SELECT 1 FROM document_readings r
      JOIN documents doc ON (doc.business_id,doc.id,doc.version)=(r.business_id,r.document_id,r.revision)
      WHERE r.business_id=$1 AND r.document_id::text<>d.original->>'document' AND doc.state='open'
      AND (r.result->>'paperKey'=d.original->>'paperKey' OR
        (r.result->'hashes') ?| ARRAY(SELECT jsonb_array_elements_text(d.original->'fotos')))) END AS overlap
      FROM checkout_drafts d WHERE business_id=$1 AND ($2::text IS NULL OR d.id::text=$2) AND ${currentDraft} AND NOT EXISTS(SELECT 1 FROM checkout_drafts newer WHERE newer.business_id=d.business_id AND newer.original->>'replaces'=d.id::text) AND NOT EXISTS(SELECT 1 FROM checkout_sales s WHERE s.business_id=d.business_id AND s.draft_id=d.id) ORDER BY created_at DESC`,
    sale ? String(sale.draft) : null,
  );
  if(!drafts.length)return {origins,stock,products,drafts};
  const ids=drafts.map(d=>d.id);
  // OP 00000 is a register placeholder, not a unique receipt number.
  for(const d of drafts){
    if(d.overlap!=null)d.original.repeated=d.overlap;
    delete d.overlap;
  }
  // Evidence for the review screen only. Never infer a sale from price or folio.
  const flagged = drafts.filter(d=>d.original.repeated && d.original.paperKey);
  if (!sale && flagged.length) {
    const matches = await rows(`SELECT DISTINCT ON (d.original->>'paperKey')
      d.original->>'paperKey' AS key, d.original->>'date' AS date,
      d.original->>'total' AS total, s.id AS sale,
      CASE WHEN doc.purpose='archive' THEN doc.id END AS archive
      FROM checkout_drafts d JOIN documents doc ON doc.business_id=d.business_id
        AND doc.id::text=d.original->>'document' AND doc.version::text=d.original->>'revision'
      LEFT JOIN checkout_sales s ON s.business_id=d.business_id AND s.draft_id=d.id
      WHERE d.business_id=$1 AND d.original->>'paperKey'=ANY($2::text[])
        AND (s.id IS NOT NULL OR (doc.purpose='archive' AND doc.state='open'))
      ORDER BY d.original->>'paperKey', (s.id IS NOT NULL) DESC, d.created_at DESC`,
      flagged.map(d=>d.original.paperKey));
    for (const d of flagged) d.match=matches.find(m=>m.key===d.original.paperKey);
  }
  const saved=await rows(`SELECT DISTINCT ON(result->>'draft') result FROM operations
    WHERE business_id=$1 AND result->>'draft'=ANY($2::text[]) AND (command_type='saveReview' OR (command_type='request' AND result ? 'rows'))
    ORDER BY result->>'draft', (result->>'version')::int DESC`,ids);
  for (const d of drafts) {
    const review=saved.find(r=>r.result.draft===d.id);
    if(review)d.review=review.result;
  }
  for (const d of drafts)
    for (const l of d.original.lineas) {
      if(d.original.order){l.candidates=[l.product];continue}
      const compatible=products.filter(p=>l.piezas?p.saleUnit==="piece":!l.gramos||p.saleUnit!=="piece");
      const {candidates,product}=identifyTicket(l.nombre,l.precio,compatible);
      delete l.product;
      if(product)l.product=product.id;
      l.candidates=correctionChoices(candidates,compatible).map(p=>p.id);
    }
  const requests = await rows(
    "SELECT operation_id,command_type,result FROM operations WHERE business_id=$1 AND result->>'draft'=ANY($2::text[]) AND command_type IN ('request','resolve') ORDER BY recorded_at DESC,operation_id",ids,
  );
  for(const d of drafts){
    const events=requests.filter(e=>e.result.draft===d.id && (e.result.version??0)===(d.review?.version??0));
    const request=events.find(e=>e.command_type==='request');
    d.pending=[];
    for(const [index,line] of d.original.lineas.entries()){
      const row=d.review?.rows.find(r=>r.index===index);
      if(row){
        if(line.candidates.includes(row.product))line.product=row.product;
        else delete line.product; // Preserve an explicit rejection of the suggestion.
      }
      const decision=events.find(e=>e.command_type==='resolve'&&e.result.index===index&&e.result.request===request?.operation_id);
      if(decision&&line.candidates.includes(decision.result.productId)){
        const chosen=products.find(p=>p.id===decision.result.productId);
        if(chosen?.version===decision.result.productVersion&&chosen.sources.includes(decision.result.source)){
          line.product=chosen.id;
          if(row)row.product=chosen.id;
          if(decision.result.price===line.precio)line.approval={price:line.precio,id:decision.operation_id};
        }
      }
      if(request&&(request.result.indices??[0]).includes(index)&&decision?.result.request!==request.operation_id)
        d.pending.push(index);
    }
    // Extra rows have no paper index. Address them only within this saved revision.
    for(const index of request?.result.indices??[]){
      if(index<100)continue;
      const item=extraItem(d.review?.rows,index,products);
      if(!item||events.some(e=>e.command_type==="resolve"&&e.result.index===index&&e.result.request===request.operation_id))continue;
      (d.extra??={})[index]=item;
      d.pending.push(index);
    }
    d.requested=d.pending.length>0;
    if(d.requested)d.requestId=request.operation_id;
  }
  return {origins,stock,products,drafts};
}
function extraItem(rows,index,products){
  const row=rows?.[index-100];
  if(row?.index!==null)return;
  const product=products.find(p=>p.active&&p.id===row.product);
  if(!product)return;
  return {nombre:product.name,product:product.id,candidates:[product.id],precio:null,importe:0,
    ...(product.saleUnit==="piece"?{piezas:Number(row.weight)||null}:
      {gramos:Math.round(Number(row.weight.replace(",","."))*1000)||null})};
}
function reviewRows(p,d,s){
  ensure(Array.isArray(p.rows)&&p.rows.length>0&&p.rows.length<=100,'INVALID');
  const used=new Set();
  const rows=p.rows.map(({index,product,weight,channel})=>{
    ensure(index===null||(Number.isInteger(index)&&d.original.lineas[index]&&!used.has(index)),'INVALID');
    used.add(index);
    ensure(typeof weight==='string'&&/^[0-9.,]{0,12}$/.test(weight),'INVALID');
    ensure(product===''||s.products.some(x=>x.id===product&&x.active),'STALE');
    if(index!==null&&product)ensure(d.original.lineas[index].candidates.includes(product),"SOURCE");
    if(channel!==undefined){
      const chosen=s.products.find(v=>v.id===product);
      const candidates=s.products.filter(v=>d.original.lineas[index]?.candidates.includes(v.id));
      ensure(chosen&&!d.original.order&&validSaleChannel(chosen,saleChannels(chosen.sources,s.origins).find(g=>g.key===channel),candidates),"SOURCE");
      return {index,product,weight,channel};
    }
    return {index,product,weight};
  });
  return rows;
}
export function register(pool, actor, generation, purpose = "test") {
  const b = actor.businessId;
  const action = (apply, roles = ["cashier", "admin"]) => ({
    roles,
    normalize: (x) => x,
    async apply(db, a, c) {
      const q = (sql, ...args) => db.query(sql, [b, ...args]);
      const result = await apply(q, c.payload, c.operationId, () =>
        state(db, b, actor.userId, c.type==="sale"?c.payload:null),
      );
      return { result, audit: result };
    },
  });
  const store = new OperationStore(pool, purpose, {
    verifyPayment:action(async(q,p)=>{
      const s=await ticket(q,p.sale,actor.userId);
      ensure(!s.voided&&s.version===p.version&&p.confirm===true&&p.closed===!!s.closed_at,"STALE");
      const check=s.checks.find(c=>c.method===p.method);
      ensure(check&&check.verified===null&&valid(p.amount)&&typeof p.reference==="string"&&
        p.reference.trim().length>=3&&p.reference.length<=100,"EVIDENCE");
      const reference=p.reference.trim();
      ensure(!(await q("SELECT 1 FROM operations WHERE business_id=$1 AND command_type='verifyPayment' AND result->>'referenceKey'=$2",
        key(reference))).rowCount,"DUPLICATE");
      const linkedEvidence=[];
      if(p.document){
        ensure(!check.document,"EVIDENCE");
        linkedEvidence.push(await evidenceFor(q,actor,p.method,p.document));
      }
      return {sale:s.id,day:s.day_id,method:p.method,afterClose:!!s.closed_at,
        reference,referenceKey:key(reference),amount:p.amount,expected:check.expected,
        difference:p.amount-check.expected,linkedEvidence};
    },["admin"]),
    flagSale:action(async(q,p)=>{
      const s=await ticket(q,p.sale,actor.userId);
      ensure(!s.voided&&s.version===p.version,"STALE");
      return {sale:s.id,reason:reason(p)};
    }),
    correctSale:action(async(q,p,id)=>{
      const s=await ticket(q,p.sale,actor.userId);
      ensure(s.version===p.version&&p.confirm===true&&p.closed===!!s.closed_at,"STALE");
      if(s.voided)ensure(p.linkOnly===true&&p.replacement&&!s.events.some(e=>e.result.replacement)&&!p.movePayment,"STALE");
      else ensure(!p.linkOnly,"STALE");
      const result={sale:s.id,day:s.day_id,afterClose:!!s.closed_at,reason:reason(p),voided:p.voided===true};
      if(p.replacement!==undefined){
        ensure(result.voided&&typeof p.replacement==="string"&&p.replacement!==s.id,"INVALID");
        const target=await ticket(q,p.replacement,actor.userId);
        ensure(target.id!==s.id&&!target.voided&&!target.replacesSale&&target.day_id===s.day_id&&
          !target.original.order&&!s.original.order&&target.version===p.replacementVersion,"STALE");
        result.replacement=target.id;
        if(s.voided)return {...result,linkOnly:true,payments:s.payments,settlement:s.settlement,adjustment:{cash:0,card:0,transfer:0}};
      }
      const payments={...s.payments}, prior={...s.settlement.actual};
      if(p.movePayment!==undefined){
        const {from,to}=p.movePayment??{};
        ensure(!result.voided&&methods.includes(from)&&methods.includes(to)&&from!==to&&payments[from]>0,"PAYMENT");
        ensure(!s.settlement.separated&&!s.checks.some(c=>[from,to].includes(c.method)&&
          (c.document||c.verified!==null)),"EVIDENCE");
        payments[to]=(payments[to]??0)+payments[from];
        delete payments[from];
        prior[to]+=prior[from];
        prior[from]=0;
        ensure(to!=="transfer"||prior[to]===payments[to],"PAYMENT");
        result.movePayment={from,to};
      }
      if(result.voided){
        // Only an erroneous record. Restore its own allocations, never select fresh lots again.
        for(const [index,line] of s.lines.entries()){
          if(line.pieces){
            for(const l of line.allocations){
              ensure((await q("UPDATE piece_lots SET remaining=remaining+$3,version=version+1 WHERE business_id=$1 AND id=$2 AND remaining+$3<=1000000000",l.lot,l.pieces)).rowCount,"STALE");
              await q("INSERT INTO piece_entries VALUES($1,$2,$3,$4,$5,'sale_correction')",id,l.lot,index,l.pieces);
            }
            continue;
          }
          for(const l of line.allocations){
            ensure((await q(`UPDATE stock_balances SET grams=grams+$4,version=version+1
              WHERE business_id=$1 AND lot_id=$2 AND location_id=$3 AND grams IS NOT NULL AND grams+$4<=1000000000`,
              l.lot,l.location,l.grams)).rowCount,"STALE");
            await q("INSERT INTO inventory_entries(business_id,id,operation_id,lot_id,location_id,kind,delta_grams,reason) VALUES($1,$2,$3,$4,$5,'sale_correction',$6,$7)",randomUUID(),id,l.lot,l.location,l.grams,result.reason);
          }
          await q("UPDATE stock_sources SET version=version+1 WHERE business_id=$1 AND id=$2",line.sourceId);
        }
      }
      const actual={},delta={},adjustment={};
      for(const m of methods){
        const nominal=payments[m]??0;
        const value=result.voided?0:p.movePayment?prior[m]:p.actual?.[m];
        ensure(valid(value)&&(result.voided||((value>0)===(nominal>0)&&(m!=="transfer"||value===nominal))),"PAYMENT");
        actual[m]=value;delta[m]=result.voided?0:value-nominal;
        adjustment[m]=value-s.settlement.actual[m];
      }
      ensure(methods.some(m=>adjustment[m]!==0),"PAYMENT");
      return {...result,payments,adjustment,settlement:{...s.settlement,actual,delta,pending:methods.some(m=>delta[m]!==0),corrected:true}};
    },["admin"]),
    open: action(async (q, p, id, read) => {
      const {day,registerId,multiple}=await read();
      ensure(registerId&&(!multiple&&p.registerId===undefined||p.registerId===registerId),"REGISTER_UNASSIGNED");
      ensure(valid(p.opening) && !day, "OPEN");
      await q(
        "INSERT INTO register_days(business_id,id,opening,register_id) VALUES($1,$2,$3,$4)",
        id,
        p.opening,registerId,
      );
      return { day: id, opening: p.opening };
    }),
    archiveTicket: action(async(q,p)=>{
      ensure(typeof p.date==='string'&&/^[1-9]\d{3}-\d\d-\d\d$/.test(p.date)&&Number.isFinite(Date.parse(p.date))&&
        new Date(p.date).toISOString().slice(0,10)===p.date,'INVALID');
      const row=(await q(`SELECT doc.id FROM checkout_drafts d
        JOIN documents doc ON doc.business_id=d.business_id AND doc.id::text=d.original->>'document'
        WHERE d.business_id=$1 AND d.id=$2 AND doc.purpose='sale' AND doc.state='open'
        AND d.original->>'revision'=doc.version::text AND d.original->>'date'=$3
        AND $3::date <= (doc.created_at AT TIME ZONE 'America/Mexico_City')::date
        AND $3::date < (now() AT TIME ZONE 'America/Mexico_City')::date
        AND NOT EXISTS(SELECT FROM register_days WHERE business_id=$1 AND closed_at IS NULL
          AND (opened_at AT TIME ZONE 'America/Mexico_City')::date <= $3::date)
        AND NOT EXISTS(SELECT FROM checkout_sales s JOIN checkout_drafts other
          ON other.business_id=s.business_id AND other.id=s.draft_id WHERE s.business_id=$1
          AND other.original->>'document'=doc.id::text)
        FOR UPDATE OF doc`,p.draft,p.date)).rows[0];
      ensure(row,'STALE');
      await q("UPDATE documents SET purpose='archive',ticket_date=$3::date WHERE business_id=$1 AND id=$2",row.id,p.date);
      return {document:row.id,date:p.date};
    },["admin"]),
    fromReading: action(async (q,p,id)=>{
      const item=(await q(`SELECT r.result,d.id,d.version FROM document_readings r
        JOIN documents d ON r.business_id=d.business_id AND d.id=r.document_id AND d.version=r.revision
        JOIN memberships m ON m.business_id=d.business_id AND m.user_id=$5
        WHERE d.business_id=$1 AND d.id=$2 AND d.version=$3 AND r.generation=$4
          AND d.state='open' AND d.purpose='sale' AND (d.owner_id=$5 OR m.role='admin')`,
        p.document,p.version,generation,actor.userId)).rows[0];
      const r=await recoverReading(item?.result);
      ensure(r?.kind==='sale'&&r.lines?.length&&r.lines.length<=100,'STALE');
      const photoHash=hash([...r.hashes].sort());
      ensure(!(await q(`SELECT FROM checkout_sales s JOIN checkout_drafts d ON (d.business_id,d.id)=(s.business_id,s.draft_id)
        WHERE s.business_id=$1 AND (d.original->>'document'=$2 OR d.original->'fotos' ?| $3::text[])`,
        item.id,r.hashes)).rowCount,'DUPLICATE');
      const fp=hash([photoHash,item.id,item.version]);
      const old=(await q(`SELECT d.id FROM checkout_drafts d
        WHERE d.business_id=$1 AND (d.fingerprint=$2 OR d.fingerprint=$3 OR d.original->>'photoHash'=$2)
        AND ${currentDraft} ORDER BY d.created_at DESC LIMIT 1`,photoHash,fp)).rows[0];
      if(old){
        ensure(!(await q('SELECT 1 FROM checkout_sales WHERE business_id=$1 AND draft_id=$2',old.id)).rowCount,'DUPLICATE');
        return {draft:old.id};
      }
      const payload={document:item.id,revision:item.version,generation,photoHash,
        provider:r.provider??null,
        date:r.date,issuer:r.issuer,reference:r.reference,repeated:r.repeated,paperKey:r.paperKey??null,
        lineas:r.lines.map(({nombre,gramos,piezas,precio,importe})=>({nombre,...piezas?{piezas}:{gramos},precio,importe})),
        total:r.total,fotos:r.hashes,mixed:r.mixed,otherTotal:r.otherTotal??null};
      await q('INSERT INTO checkout_drafts VALUES($1,$2,$3,$4,now())',id,fp,payload);
      return {draft:id};
    }),
    saveReview: action(async(q,p,id,read)=>{
      const s=await read(),d=s.drafts.find(d=>d.id===p.draft);
      ensure(d&&p.version===(d.review?.version??0),'STALE');
      const rows=reviewRows(p,d,s);
      return {draft:d.id,version:p.version+1,rows};
    }),
    capture: action(async (q, p, id, read) => {
      ensure(
        Array.isArray(p.fotos) &&
          p.fotos.length &&
          p.fotos.every((h) => /^[a-f0-9]{64}$/.test(h)),
      );
      const fp = hash([...p.fotos].sort());
      const old = (
        await q(
          "SELECT id FROM checkout_drafts WHERE business_id=$1 AND fingerprint=$2",
          fp,
        )
      ).rows[0];
      if (old) return { draft: old.id, duplicate: true };
      if (p.replaces)
        ensure(
          (await read()).drafts.some((d) => d.id === p.replaces),
          "STALE",
        );
      await q(
        "INSERT INTO checkout_drafts VALUES($1,$2,$3,$4,now())",
        id,
        fp,
        p,
      );
      return { draft: id };
    }),
    request: action(async (q, p, id, read) => {
      const s = await read(),
        draft = s.drafts.find((d) => d.id === p.draft);
      ensure(draft && !draft.requested, "STALE");
      if(p.rows)ensure(p.version===(draft.review?.version??0),"STALE");
      const rows=p.rows?reviewRows(p,draft,s):undefined;
      const indices=p.indices??draft.original.lineas.map((_,i)=>i);
      ensure(Array.isArray(indices)&&indices.length&&indices.every(i=>Number.isInteger(i)&&(draft.original.lineas[i]||extraItem(rows,i,s.products)))&&new Set(indices).size===indices.length,"INVALID");
      return {
        draft: draft.id,
        indices,version:(draft.review?.version??0)+(p.rows?1:0),
        ...(rows?{rows}:{}),
        items: draft.original.lineas.map((l) => l.nombre),
      };
    }),
    resolve: {
      roles: ["admin"],
      normalize: (p) => p,
      async apply(db, a, c) {
        const p = {...c.payload},
          s = await state(db, b, actor.userId),
          d = s.drafts.find((item) => item.id === p.draft);
        ensure(
          d?.requested && d.pending.includes(p.index) &&
            (!p.request||p.request===d.requestId) &&
            Number.isInteger(p.index) &&
            (d.original.lineas[p.index]||d.extra?.[p.index]),
          "STALE",
        );
        const original = d.original.lineas[p.index]??d.extra[p.index],
          matched = s.products.find((x) => x.id === original.product);
        const product = s.products.find((x) => x.active && x.id === p.product);
        if(product?.saleUnit==="piece"){
          ensure(!original.gramos&&original.candidates.includes(product.id)&&p.source===product.id&&
            p.request===d.requestId&&p.productVersion===product.version&&!p.opening&&!p.createOwn&&!p.authorizeAlias,"SOURCE");
          ensure(product.price>0&&original.precio>0&&p.authorizePrice===true&&p.price===original.precio,"PRICE");
          const result={draft:d.id,index:p.index,version:d.review?.version??0,request:d.requestId,
            productId:product.id,productVersion:product.version,source:product.id,price:p.price};
          return {result,audit:result};
        }
        ensure(!original.piezas,"SOURCE");
        const variant=ambiguousCut(original.nombre)||original.candidates.length>1;
        if(p.index>=100)ensure(product&&matched===product&&p.request===d.requestId,"SOURCE");
        ensure(!matched || matched === product || variant, "SOURCE");
        const alias=product&&p.authorizeAlias===true&&p.request===d.requestId&&
          product.version===p.productVersion&&canAuthorizeAlias(original.nombre,product,s.products);
        ensure(product?original.candidates.includes(product.id)||alias:!variant,"SOURCE");
        if(!product)ensure(!original.candidates.length&&!s.products.some(x=>exactTicketIdentity(original.nombre,x.name,x.aliases)),"CATALOG_DUPLICATE");
        const opening=p.opening;
        const events=[];
        if(opening!==undefined){
          ensure(opening&&p.source===null&&p.request===d.requestId&&!variant&&
            !product?.sources.length&&!d.original.repeated&&!d.original.historical,"SOURCE");
          ensure(valid(opening.grams)&&opening.grams>0&&opening.grams>=(original.gramos||0)
            &&["ambient","fresh","chilled","frozen"].includes(opening.condition)&&
            s.locations.some(l=>l.id===opening.locationId)&&typeof opening.reference==="string"&&
            opening.reference.trim().length>=3&&opening.reference.length<=100,"STOCK");
          const name=product?.name??original.nombre;
          const groupName=product?.family??s.groups.find(g=>g.id===p.group)?.name;
          ensure(!s.origins.some(o=>ownSource(name,o.name)),"SOURCE");
          ensure(groupName&&compatibleSource(name,groupName,name),"SOURCE");
          const origin=inventoryHandlers["source.create"],count=inventoryHandlers["inventory.opening"];
          p.source=randomUUID();
          await origin.apply(db,a,{...c,type:"source.create",payload:origin.normalize({id:p.source,name})});
          const opened=await count.apply(db,a,{...c,type:"inventory.opening",expectedVersions:{source:1},
            payload:count.normalize({sourceId:p.source,reference:opening.reference,observedOn:opening.date,
              reason:"Physical count before sale · "+d.id,lines:[{id:randomUUID(),reference:opening.reference,
                condition:opening.condition,locationId:opening.locationId,grams:String(opening.grams)}]})});
          events.push(...opened.events);
        }else if(p.createOwn===true){
          const name=product?.name??original.nombre;
          const family=product?.family??s.groups.find(g=>g.id===p.group)?.name;
          ensure(p.request===d.requestId&&p.source===null&&!product?.sources.length&&
            !variant&&family&&compatibleSource(name,family,name)&&!s.origins.some(o=>ownSource(name,o.name)),"SOURCE");
          p.source=randomUUID();
          const create=inventoryHandlers["source.create"];
          await create.apply(db,a,{...c,type:"source.create",payload:create.normalize({id:p.source,name})});
        }else ensure(s.origins.some(l=>l.source===p.source),"SOURCE");
        const reason = "Receipt line resolution";
        const family=product?.family??s.groups.find(g=>g.id===p.group)?.name;
        const sourceName=opening||p.createOwn===true?(product?.name??original.nombre):s.origins.find(l=>l.source===p.source)?.name;
        ensure((product&&product.sources.includes(p.source))||
          (family&&sourceName&&compatibleSource(product?.name??original.nombre,family,sourceName)),"SOURCE");
        ensure(!product||!product.sources.length||(product.sources.length===1&&product.sources[0]===p.source),"SOURCE");
        if(product?.price&&original.precio&&product.price!==original.precio){
          ensure(p.authorizePrice===true&&p.request===d.requestId&&p.productVersion===product.version&&p.price===original.precio,"PRICE");
        }
        const productId = product?.id || randomUUID();
        if (!product) {
          ensure(
            p.product === null &&
              valid(p.price) &&
              p.price > 0 &&
              s.groups.some((x) => x.id === p.group),
            "PRICE",
          );
          const create = catalogHandlers["product.create"];
          const created=await create.apply(db, a, {
            ...c,
            payload: create.normalize({
              id: productId,
              name: original.nombre,
              groupId: p.group,
              aliases: [],
              active: true,
              priceCentsPerKg: String(p.price),
              reason,
            }),
          });
          events.push(...created.events);
        } else if ((!matched&&!variant) || !product.price) {
          ensure(
            valid(p.price) &&
              p.price > 0 &&
              (!original.precio || p.price === original.precio),
            "PRICE",
          );
          const update = catalogHandlers["product.update"];
          const updated=await update.apply(db, a, {
            ...c,
            expectedVersions: { product: product.version },
            payload: update.normalize({
              id: productId,
              groupId: product.group_id,
              name: product.name,
              aliases:
                matched ||
                variant||product.aliases.some((n) => key(n) === key(original.nombre))
                  ? product.aliases
                  : [...product.aliases, original.nombre],
              priceCentsPerKg: String(product.price || p.price),
              active: true,
              reason,
            }),
          });
          events.push(...updated.events);
        }
        const bind = inventoryHandlers["product.bind-sources"];
        if (!product?.sources.includes(p.source)){
          const linked=await bind.apply(db, a, {
            ...c,
            expectedVersions: { binding: product?.binding_version || 1 },
            payload: bind.normalize({
              productId,
              sourceIds: [...(product?.sources || []), p.source],
              reason,
            }),
          });
          events.push(...linked.events);
        }
        const result = {
          ...(opening?{opening}:{}),
          ...(alias?{alias:original.nombre}:{}),
          draft: p.draft,
          version:d.review?.version??0,
          request:d.requestId,
          productVersion:product?product.version+((!matched&&!variant)||!product.price?1:0):1,
          price:p.authorizePrice===true&&product&&p.price===original.precio?p.price:null,
          productId,
          source: p.source,
          index: p.index,
        };
        return { result, audit: result,events };
      },
    },
    move: action(async (q, p, id, read) => {
      const s = await read();
      ensure(!s.day||s.day.date===s.day.today,"DAY_EXPIRED");
      const method=p.method??"cash";
      const reference=typeof p.reference==="string"?p.reference.trim():"";
      ensure(
        s.day &&
          p.day === s.day.id &&
          methods.includes(method) &&
          Number.isSafeInteger(p.delta) &&
          p.delta !== 0 &&
          valid(Math.abs(p.delta)) &&
          s.totals[method] + p.delta >= 0 &&
          reference.length<=100 &&
          typeof p.reason === "string" &&
          p.reason.trim().length >= 3 &&
          p.reason.length <= 150,
        "MOVEMENT",
      );
      if(reference)ensure(!(await q(`SELECT 1 FROM register_entries e JOIN operations o
          ON e.business_id=o.business_id AND e.operation_id=o.operation_id
          WHERE e.business_id=$1 AND e.day_id=$2 AND lower(o.result->>'reference')=lower($3)
          AND coalesce(o.result->>'registerMethod','cash')=$4`,p.day,reference,method)).rowCount,"DUPLICATE");
      if(!reference&&s.moves.some(m=>m.method===method&&m.delta===p.delta&&key(m.reason)===key(p.reason)))
        ensure(p.distinct===true,"DUPLICATE");
      await q(
        "INSERT INTO register_entries VALUES($1,$2,$3,$4,$5)",
        id,
        p.day,
        p.delta,
        p.reason.trim(),
      );
      return { delta:p.delta,reason:p.reason.trim(),registerMethod:method,reference };
    }),
    close: action(async (q, p, id, read) => {
      const s = await read();
      ensure(
        s.day &&
          s.day.id === p.day &&
          methods.every(
            (m) =>
              (valid(p.counted[m]) ||
                (m !== "cash" && p.counted[m] === null)) &&
              s.totals[m] === p.expected[m],
          ),
        "STALE",
      );
      const difference = Object.fromEntries(
        methods.map((m) => [
          m,
          p.counted[m] === null ? null : p.counted[m] - s.totals[m],
        ]),
      );
      const explanations={};
      if(p.explanations!==undefined){
        ensure(p.explanations&&typeof p.explanations==="object"&&!Array.isArray(p.explanations),"INVALID");
        for(const [method,entry] of Object.entries(p.explanations)){
          ensure(methods.includes(method)&&difference[method]!=null&&difference[method]!==0&&
            ["Conteo","Medio de pago","Ticket pendiente","Otro"].includes(entry?.tag)&&
            typeof entry.note==="string"&&entry.note.trim().length>=3&&entry.note.length<=200,"INVALID");
          explanations[method]={tag:entry.tag,note:entry.note.trim()};
        }
      }
      const result = {
        day: p.day,
        explanations,
        expected: s.totals,
        counted: p.counted,
        difference,
        sales: s.sales.length,
        checks:s.checks,
        summary: s.summary,
        pending: s.sales
          .filter((x) => x.settlement?.pending)
          .map((x) => ({ id: x.id, delta: x.settlement.delta })),
      };
      await q(
        "UPDATE register_days SET closed_at=now(),reconciliation=$3 WHERE business_id=$1 AND id=$2",
        p.day,
        result,
      );
      return result;
    }),
    sale: action(async (q, p, id, read) => {
      const s = await read(),
        draft = s.drafts.find((d) => d.id === p.draft);
      ensure(s.day && s.day.id === p.day, "STALE");
      ensure(s.day.date===s.day.today,"DAY_EXPIRED");
      const manual = p.manual === true && p.draft === null;
      ensure(manual || draft, "DUPLICATE");
      const original = manual
        ? { manual: true, total: p.reviewTotal, lineas: [] }
        : draft.original;
      const draftId = manual ? id : p.draft;
      ensure((p.reviewVersion??0)===(draft?.review?.version??0),'STALE');
      if(p.document!==undefined){
        ensure(manual&&Number.isSafeInteger(p.revision)&&p.revision>=2&&p.revision<2147483648,"INVALID");
        const document=uuid(p.document);
        const images=(await q(`SELECT DISTINCT ON(i.slot) i.slot,i.sha256 FROM documents d JOIN document_images i
          ON (i.business_id,i.document_id)=(d.business_id,d.id)
          WHERE d.business_id=$1 AND d.id=$2 AND d.version=$3 AND d.owner_id=$4
          AND d.state='open' AND d.purpose='sale'
          ORDER BY i.slot,i.revision DESC`,document,p.revision,actor.userId)).rows;
        ensure(images.length&&images.every((image,i)=>image.slot===i+1),"STALE");
        const fotos=images.map(image=>image.sha256),photoHash=hash([...fotos].sort());
        ensure(!(await q(`SELECT 1 FROM checkout_drafts d WHERE business_id=$1 AND
          (${currentDraft} OR EXISTS(SELECT FROM checkout_sales s WHERE s.business_id=d.business_id AND s.draft_id=d.id)) AND
          (original->>'document'=$2 OR fingerprint=$3 OR original->>'photoHash'=$3 OR original->'fotos' ?| $4::text[])`,
          document,photoHash,fotos)).rowCount,"DUPLICATE");
        Object.assign(original,{document,revision:p.revision,generation,photoHash,fotos});
      }
      if(original.document){
        ensure(original.generation===generation&&(await q("SELECT 1 FROM documents WHERE business_id=$1 AND id=$2 AND version=$3 AND state='open' FOR UPDATE",original.document,original.revision)).rowCount,'STALE');
        if(!original.date||original.date!==s.day.date)ensure(p.dateReviewed===true,'HISTORY');
        if(original.repeated)ensure(p.distinct===true&&p.distinctReview==="another-sale",'DUPLICATE');
      }
      if (original.mixed)
        ensure(p.separated === true && purpose === "test", "MIXED_DOCUMENT");
      if (original.historical)
        ensure(purpose === "test" && p.historicalReview === true, "HISTORY");
      const corrected = manual || p.corrected === true;
      if (corrected) ensure(p.reviewTotal === original.total, "TOTAL");
      ensure(
        p.confirm === true &&
          Array.isArray(p.lines) &&
          (corrected || p.lines.length === original.lineas.length) &&
          p.lines.length <= 100 &&
          p.lines.length,
      );
      const lines = [];
      const originalIndices=new Set();
      let total = 0;
      for (const l of p.lines) {
        const product = s.products.find((v) => v.active && v.id === l.product);
        ensure(product && product.sources.length === 1, "SOURCE");
        const piece=product.saleUnit==="piece";
        ensure(piece?l.grams===undefined&&l.channel===undefined:l.pieces===undefined,"SOURCE");
        const quantity=piece?l.pieces:l.grams;
        const field=piece?"pieces":"grams";
        const channel=l.channel===undefined?null:saleChannels(product.sources,s.origins).find(g=>g.key===l.channel);
        if(l.channel!==undefined)ensure(corrected&&!original.order&&validSaleChannel(product,channel,
          s.products.filter(v=>original.lineas[l.index]?.candidates.includes(v.id))),"SOURCE");
        const sourceId=channel?.id??product.sources[0];
        const eligible = s.stock.filter(
          (v) => v.source === sourceId && v.condition !== "unknown" && v[field]!=null,
        );
        const before = eligible.reduce((sum, v) => sum + v[field], 0);
        ensure(valid(quantity) && quantity > 0 && quantity <= before, "STOCK");
        ensure(
          product.version === l.productVersion &&
            product.binding_version === l.bindingVersion &&
            before === l.before,
          "STALE",
        );
        const snapshot = eligible.map((v) => [v.lot, v.location_id, v.version]);
        ensure(hash(l.snapshot ?? []) === hash(snapshot), "STALE");
        const index=corrected&&l.index!==undefined?l.index:lines.length;
        ensure(index===null||Number.isInteger(index)&&!originalIndices.has(index),"INVALID");
        originalIndices.add(index);
        const orig = index===null?null:original.lineas[index];
        if(!manual&&index!==null){
          ensure(orig?.candidates.includes(product.id),"SOURCE");
          if(!corrected)ensure(orig.product===product.id,"SOURCE");
        }
        const approval=orig?.product===product.id?orig.approval:null;
        const appliedPrice=approval?.price??product.price;
        if (
          !manual &&
          orig?.precio
        )
          ensure(orig.precio === appliedPrice, "PRICE");
        ensure(
          valid(appliedPrice) &&
            appliedPrice > 0 &&
            appliedPrice === l.price,
          "PRICE",
        );
        ensure(piece?!orig?.gramos:!orig?.piezas,"SOURCE");
        const amount = piece?quantity*appliedPrice:Math.floor((quantity * appliedPrice + 500) / 1000);
        if (!corrected)
          ensure(
            amount === orig.importe &&
              (!orig.gramos || orig.gramos === l.grams)&&(!orig.piezas||orig.piezas===l.pieces),
            "TOTAL",
          );
        ensure(
          valid(amount) &&
            amount > 0 &&
            Number.isSafeInteger(quantity * appliedPrice),
        );
        total += amount;
        let remaining = quantity;
        const allocations = [];
        for (const stock of eligible) {
          if (!remaining) break;
          if (!stock[field]) continue;
          const taken = Math.min(remaining, stock[field]);
          allocations.push({
            lot: stock.lot,
            location: stock.location_id,
            [field]:taken,
            before: stock[field],
            after: stock[field] - taken,
            condition: stock.condition,
          });
          remaining -= taken;
          stock[field] -= taken;
        }
        ensure(!remaining, "STOCK");
        lines.push({
          name: product.name,
          product: l.product,
          source: eligible[0].name,
          sourceId,
          ...(channel?{originalSourceId:product.sources[0],channelCorrection:l.channel}:{}),
          allocations,
          policy: "condition-recorded-desc-id",
          [field]:quantity,
          price: l.price,
          approval:approval?.id??null,
          catalogPrice:product.price,
          amount,
          before,
          after: before - quantity,
        });
      }
      ensure(total === original.total && valid(total), "TOTAL");
      if(original.order){
        const signature=parts=>canonical(parts.map(l=>[l.product,l.grams??null,l.pieces??null,l.price]).sort());
        const ordered=original.lineas.map(l=>({product:l.product,grams:l.gramos,pieces:l.piezas,price:l.precio}));
        ensure(signature(ordered)===signature(lines),"ORDER_INVALID");
      }
      const { cash, card, transfer, received } = p;
      // Independently reconstruct the cash seen by the cashier. A suggested
      // ticket amount by itself is never evidence of cash actually received.
      let cashEntry = null;
      if (cash > 0) {
        const entry = p.cashEntry;
        ensure(
          entry &&
            (entry.net !== null || entry.received !== null) &&
            (entry.net === null || valid(entry.net)) &&
            (entry.received === null || valid(entry.received)),
          "CASH_REVIEW",
        );
        const net = entry.net ?? Math.min(cash, entry.received);
        const tendered = entry.received ?? net;
        ensure(
          net === p.netCash &&
            tendered === received &&
            entry.delta === net - cash &&
            entry.change === tendered - net,
          "CASH_REVIEW",
        );
        cashEntry = {
          net: entry.net,
          received: entry.received,
          delta: entry.delta,
          change: entry.change,
        };
      }
      const actual = {
        cash: p.netCash ?? cash,
        card: p.netCard ?? card,
        transfer,
      };
      const delta = {
        cash: actual.cash - cash,
        card: actual.card - card,
        transfer: 0,
      };
      const pending = !!(delta.cash || delta.card);
      ensure(
        [actual.cash, actual.card].every(valid) &&
          actual.cash > 0 === cash > 0 &&
          actual.card > 0 === card > 0 &&
          (pending
            ? p.roundingConfirmed === true
            : p.roundingConfirmed !== true),
        "PAYMENT",
      );
      if (original.mixed && original.otherTotal != null)
        ensure(actual.card === original.otherTotal, "VOUCHER");
      const settlement = {
        cashEntry,
        actual,
        delta,
        pending,
        corrected,
        manual,
        separated: !!original.mixed,
        historicalReview: !!original.historical,
        ...(p.distinct===true&&p.distinctReview==="another-sale"?{distinctReview:"another-sale"}:{}),
        order:original.order??null,
      };
      if(p.evidence){
        settlement.evidence=[];
        for(const method of ["card","transfer"]){
          if(!p.evidence[method])continue;
          ensure(actual[method]>0,"EVIDENCE");
          const attachment=await evidenceFor(q,actor,method,p.evidence[method]);
          ensure(!settlement.evidence.some(e=>e.images.some(i=>attachment.images.some(j=>i.sha256===j.sha256))),"EVIDENCE");
          settlement.evidence.push(attachment);
        }
      }
      ensure(
        [cash, card, transfer, received].every(valid) &&
          total === cash + card + transfer &&
          received >= actual.cash &&
          (cash > 0 || received === 0),
        "PAYMENT",
      );
      let signature = hash(
        lines.map((l) => [l.product, l.pieces?"piece:"+l.pieces:l.grams, l.price]).sort(),
      );
      if (
        (
          await q(
            "SELECT id FROM checkout_sales WHERE business_id=$1 AND signature=$2",
            signature,
          )
        ).rowCount
      ) {
        ensure(p.distinct === true&&(!original.document||p.distinctReview==="another-sale"), "DUPLICATE");
        signature = hash([signature, draftId]);
        settlement.distinct = true;
      }
      if (manual)
        await q(
          "INSERT INTO checkout_drafts VALUES($1,$2,$3,$4,now())",
          draftId,
          hash(["manual", id]),
          {
            ...original,
            lineas: lines.map((l) => ({
              nombre: l.name,
              ...(l.pieces?{piezas:l.pieces}:{gramos:l.grams}),
              precio: l.price,
              importe: l.amount,
            })),
          },
        );
      await q(
        "INSERT INTO checkout_sales(business_id,id,day_id,draft_id,signature,lines,total,received,change_due) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        id,
        p.day,
        draftId,
        signature,
        JSON.stringify(lines),
        total,
        received,
        received - actual.cash,
      );
      for (const method of methods)
        if (p[method])
          await q(
            "INSERT INTO checkout_payments VALUES($1,$2,$3,$4)",
            id,
            method,
            p[method],
          );
      for (const [index,line] of lines.entries()) for (const l of line.allocations) {
        if(line.pieces){
          ensure((await q("UPDATE piece_lots SET remaining=remaining-$3,version=version+1 WHERE business_id=$1 AND id=$2 AND remaining=$4",l.lot,l.pieces,l.before)).rowCount,"STALE");
          await q("INSERT INTO piece_entries VALUES($1,$2,$3,$4,$5,'sale')",id,l.lot,index,-l.pieces);
          continue;
        }
        ensure(
          (
            await q(
              "UPDATE stock_balances SET grams=grams-$4,version=version+1 WHERE business_id=$1 AND lot_id=$2 AND location_id=$3 AND grams=$5",
              l.lot,
              l.location,
              l.grams,
              l.before,
            )
          ).rowCount,
          "STALE",
        );
        await q(
          "INSERT INTO inventory_entries(business_id,id,operation_id,lot_id,location_id,kind,delta_grams,reason) VALUES($1,$2,$3,$4,$5,'sale',$6,'Confirmed sale')",
          randomUUID(),
          id,
          l.lot,
          l.location,
          -l.grams,
        );
        await q(
          "UPDATE stock_sources SET version=version+1 WHERE business_id=$1 AND id=(SELECT source_id FROM lots WHERE business_id=$1 AND id=$2)",
          l.lot,
        );
      }
      return {
        id,
        total,
        lines,
        cash,
        card,
        transfer,
        received,
        settlement,
        change: received - actual.cash,
      };
    }),
  });
  return {
    history:async({sale="",search="",cursor="",method="",date="",closures=false})=>{
      ensure(typeof search==="string"&&search.length<=100&&(!method||methods.includes(method))&&
        (!date||/^\d{4}-\d\d-\d\d$/.test(date))&&(!cursor||/^[0-9a-f-]{36}$/.test(cursor)),"INVALID");
      const db=await pool.connect();
      try{
        await db.query("BEGIN");
        const business=await lockActor(db,actor,["admin","cashier"]);
        ensure(business.recovery_state==="ready"&&business.recovery_generation===generation,"STALE");
        const q=(sql,...args)=>db.query(sql,[b,...args]);
        if(closures===true){
          const result=await q(`SELECT id, opened_at, closed_at, opening::int, reconciliation
            FROM register_days WHERE business_id=$1 AND closed_at IS NOT NULL
              AND EXISTS(SELECT FROM register_access a WHERE a.business_id=$1 AND a.user_id=$4
                AND (a.role='admin' OR a.register_id=register_days.register_id))
              AND ($2::uuid IS NULL OR (closed_at,id)<(SELECT closed_at,id FROM register_days WHERE business_id=$1 AND id=$2))
              AND ($3::text='' OR to_char(opened_at AT TIME ZONE 'America/Mexico_City','YYYY-MM-DD')=$3)
            ORDER BY closed_at DESC,id DESC LIMIT 21`,cursor||null,date,actor.userId);
          await db.query("COMMIT");
          return {items:result.rows.slice(0,20),next:result.rows.length>20?result.rows[19].id:null};
        }
        const data=sale?await ticket(q,sale,actor.userId):{items:(await q(`SELECT d.id AS draft,s.id,s.recorded_at,
          coalesce(s.total::int,(d.original->>'total')::int) AS total,d.original->>'reference' AS reference,
          coalesce(s.lines->0->>'name',d.original->'lineas'->0->>'nombre') AS name,
          to_char(r.opened_at AT TIME ZONE 'America/Mexico_City','YYYY-MM-DD') AS day,
          (SELECT o.command_type FROM operations o WHERE o.business_id=d.business_id AND o.result->>'sale'=s.id::text
           AND o.command_type IN ('flagSale','correctSale') ORDER BY o.recorded_at DESC LIMIT 1) AS event
          FROM checkout_drafts d LEFT JOIN checkout_sales s ON d.business_id=s.business_id AND d.id=s.draft_id
          LEFT JOIN register_days r ON r.business_id=s.business_id AND r.id=s.day_id
          WHERE d.business_id=$1 AND (s.id IS NOT NULL OR ${currentDraft}) AND NOT EXISTS(SELECT 1 FROM checkout_drafts n WHERE n.business_id=d.business_id AND n.original->>'replaces'=d.id::text)
          AND EXISTS(SELECT FROM register_access a WHERE a.business_id=$1 AND a.user_id=$6
            AND (a.role='admin' OR a.register_id=r.register_id OR s.id IS NULL))
          AND strpos(lower(concat_ws(' ',s.id::text,d.original->>'reference',d.original->>'date',d.original->>'issuer',
            d.original->>'lineas',s.lines::text,to_char(r.opened_at AT TIME ZONE 'America/Mexico_City','YYYY-MM-DD'),to_char(s.total/100.0,'FM9999999990.00'))),lower($2))>0
          AND ($3::uuid IS NULL OR (coalesce(s.recorded_at,d.created_at),d.id)<
            (SELECT coalesce(ss.recorded_at,dd.created_at),dd.id FROM checkout_drafts dd LEFT JOIN checkout_sales ss
             ON ss.business_id=dd.business_id AND ss.draft_id=dd.id WHERE dd.business_id=$1 AND dd.id=$3))
          AND ($4::text='' OR coalesce(
            (SELECT (o.result->'payments') ? $4 FROM operations o WHERE o.business_id=$1
             AND o.command_type='correctSale' AND o.result->>'sale'=s.id::text ORDER BY o.recorded_at DESC,o.operation_id DESC LIMIT 1),
            EXISTS(SELECT 1 FROM checkout_payments p WHERE p.business_id=$1 AND p.sale_id=s.id AND p.method=$4)))
          AND ($5::text='' OR to_char(r.opened_at AT TIME ZONE 'America/Mexico_City','YYYY-MM-DD')=$5)
          ORDER BY coalesce(s.recorded_at,d.created_at) DESC,d.id DESC LIMIT 31`,search,cursor||null,method,date,actor.userId)).rows};
        if(!sale){data.next=data.items.length>30?data.items[29].draft:null;data.items=data.items.slice(0,30)}
        await db.query("COMMIT");return data;
      }catch(e){await db.query("ROLLBACK");throw e}finally{db.release()}
    },
    read: (snapshot) => readSection(pool,snapshot,async client=>{
        // Other panels can read concurrently. Commands and revocations still require an exclusive lock.
        const business = await lockActor(client, actor, ["admin", "cashier"],"read");
        ensure(
          business.recovery_state === "ready" &&
            generation === business.recovery_generation,
          "STALE",
        );
        const data = await state(client, b,actor.userId);
        // Offer only this operator's latest unprocessed sale, never bank evidence.
        const candidates=(await client.query(`SELECT d.id,d.version,r.result->>'date' AS printed,
          CASE WHEN r.result->>'kind'='uncertain' THEN r.result END AS prior
          FROM documents d LEFT JOIN document_readings r ON r.business_id=d.business_id
            AND r.document_id=d.id AND r.revision=d.version AND r.generation=$3
          WHERE d.business_id=$1 AND d.owner_id=$2 AND d.purpose='sale'
            AND d.state='open' AND d.version>1
            AND NOT EXISTS (SELECT 1 FROM checkout_drafts c WHERE c.business_id=d.business_id
              AND c.original->>'document'=d.id::text AND c.original->>'revision'=d.version::text)
            AND (r.completed_at IS NULL OR r.result->>'kind' IN ('sale','uncertain'))
          ORDER BY (r.result->>'kind'='uncertain') ASC NULLS FIRST,d.created_at DESC,d.id DESC LIMIT 5`,[b,actor.userId,generation])).rows;
        const pendingPhotos=[];
        for(const {id,version,prior,printed} of candidates){
          const recovered=prior?await recoverReading(prior):null;
          if(!prior||recovered?.kind==='sale')pendingPhotos.push({id,version,date:recovered?.date??printed});
          else if(version>=2&&version<=4&&prior.hashes?.length===1)pendingPhotos.push({id,version,date:printed,retry:true});
        }
        return pendingPhotos.length?{...data,pendingPhoto:pendingPhotos[0],pendingPhotos}:data;
    }),
    get: (id) => store.get(actor, id),
    run: (type, payload, operationId = String(randomUUID())) =>
      store.execute(actor, {
        type,
        payload,
        operationId,
        recoveryGeneration: generation,
        expectedVersions: {},
      }),
  };
}
