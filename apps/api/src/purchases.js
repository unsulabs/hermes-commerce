import {catalogHandlers} from './catalog.js';
import {inventoryHandlers} from './inventory.js';
import {pageKeys} from "./pages.js";
import {randomUUID} from 'node:crypto';
import {OperationError,uuid,lockActor,canonical} from './operations.js';
import {postSupplierCash} from './register.js';

function check(ok,code="PURCHASE_INVALID"){if(!ok)throw new OperationError(code)}
function label(v){check(typeof v==='string' && v.trim() && v.length<=140);return v.trim()}
const key=v=>label(v).normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().replace(/\s+/g,' ');
const positive=n=>Number.isSafeInteger(n)&&n>0&&n<=1e9;
/** @returns {import('./operations.js').Handler} */
function command(fn){
 return {roles:['admin'],normalize:p=>p,async apply(db,actor,c){
   const q=(sql,...args)=>db.query(sql,[actor.businessId,...args]);
   const events=[];
   const result=await fn(q,c.payload,c.operationId,actor,c.expectedVersions,db,c,events);
   return {result,audit:result,events};
 }};
}
export const purchaseHandlers={
 'supplier.save':command(async(q,p,id,a,v)=>{
   const name=label(p.name);
   check(!(await q('SELECT 1 FROM suppliers WHERE business_id=$1 AND name_key=$2 AND id<>$3',key(name),p.id?uuid(p.id):id)).rowCount,'DUPLICATE');
   if(p.id)check((await q('UPDATE suppliers SET name=$3,name_key=$4,version=version+1 WHERE business_id=$1 AND id=$2 AND version=$5',p.id,name,key(name),v.supplier)).rowCount,'STALE');
   else await q('INSERT INTO suppliers(business_id,id,name,name_key) VALUES($1,$2,$3,$4)',id,name,key(name));
   return {id:p.id||id,name};
 }),
 'purchase.receive':command(async(q,p,id,a,v,db,commandData,events)=>{
   check((await q('SELECT 1 FROM suppliers WHERE business_id=$1 AND id=$2 AND version=$3',uuid(p.supplier),v.supplier)).rowCount,'STALE');
   const opening=p.opening===true,ref=label(p.reference);
   // Resolve new IDs on a local copy, never mutate the idempotency payload.
   const lines=Array.isArray(p.lines)?p.lines.map(l=>({...l})):null;
   check(/^\d{4}-\d\d-\d\d$/.test(p.date)&&Number.isFinite(Date.parse(p.date))&&new Date(p.date).toISOString().startsWith(p.date));
   check(Array.isArray(lines)&&(opening?lines.length===0:lines.length>0&&lines.length<=100)&&positive(p.total));
   if(p.document){
     check(!opening&&(await q("SELECT 1 FROM documents WHERE business_id=$1 AND id=$2 AND version=$3 AND owner_id=$4 AND purpose='purchase' AND state='open' AND version>1",uuid(p.document),p.revision,a.userId)).rowCount,'STALE');
     check(!(await q('SELECT 1 FROM payable_notes WHERE business_id=$1 AND document_id=$2',p.document)).rowCount,'DUPLICATE');
   }
   const newSources=new Map();
   for(const l of lines){
     if(l.pieces!==undefined){
       check(positive(l.pieces)&&positive(l.cost)&&l.grams===undefined&&!l.newSource&&!l.newProduct&&
         ['fresh','chilled','frozen','ambient'].includes(l.condition));
       const product=(await q(`SELECT id,EXISTS(SELECT FROM piece_stock_status WHERE business_id=$1 AND product_id=$2 AND pieces IS NOT NULL) AS opened
         FROM products WHERE business_id=$1 AND id=$2 AND active AND sale_unit='piece' AND version=$3`,
         uuid(l.product),v[l.product])).rows[0];
       check(product&&(product.opened||l.zeroBefore===true)&&
         (await q("SELECT FROM locations WHERE business_id=$1 AND id=$2",uuid(l.location))).rowCount,"STALE");
       continue;
     }
     check(positive(l.grams)&&positive(l.cost)&&['ambient','fresh','chilled','frozen','unknown'].includes(l.condition));
     check(['whole','half','quarter','bulk'].includes(l.presentation));
     check(['res','pollo','cerdo','otro'].includes(l.species));
     let version=v[l.source];
     if(l.newSource!==undefined){
       check(l.source===null&&l.newSource?.zeroBefore===true);
       const name=label(l.newSource.name);
       check(!l.newProduct||key(l.newProduct.name)===key(name),'SOURCE');
       const existing=newSources.get(key(name));
       if(existing){
         check(existing.species===l.species,'SOURCE');
         l.source=existing.source;
       }else{
         const create=inventoryHandlers['source.create'];
         l.source=randomUUID();
         await create.apply(db,a,{...commandData,type:'source.create',payload:create.normalize({id:l.source,name})});
         // A confirmed zero has no physical opening lot. Only the receipt adds grams.
         await q(`INSERT INTO inventory_openings(business_id,source_id,operation_id,reference,observed_on,reason,actor_id)
           VALUES($1,$2,$3,$4,$5,$6,$7)`,l.source,id,ref,p.date,'First delivery with a verified zero opening balance',a.userId);
         await q('UPDATE stock_sources SET opening_documented=true,version=version+1 WHERE business_id=$1 AND id=$2',l.source);
         events.push({type:'inventory.opened',payload:{sourceId:l.source}});
         newSources.set(key(name),{source:l.source,species:l.species});
       }
       version=2;
     }
     const source=(await q('SELECT name_key FROM stock_sources WHERE business_id=$1 AND id=$2 AND opening_documented AND version=$3',uuid(l.source),version)).rows[0];
     check(source&&(await q('SELECT 1 FROM locations WHERE business_id=$1 AND id=$2',uuid(l.location))).rowCount,'STALE');
     const species=source.name_key.match(/\b(res|pollo|cerdo)\b/)?.[1];
     check(!species||species===l.species);
     if(/\bcanal\b/.test(source.name_key))check(l.presentation!=='bulk'&&l.species!=='otro');
   }
   check(opening||lines.reduce((n,l)=>n+l.cost,0)===p.total);
   const signature=canonical(lines.map(l=>l.pieces?["piece",l.product,l.pieces,l.cost]:[l.grams,l.cost]).sort());
   const matches=(await q('SELECT reference_key,opening,issued::text,signature FROM payable_notes WHERE business_id=$1 AND supplier_id=$2 AND (reference_key=$3 OR ($4 AND opening) OR (issued=$5 AND signature=$6))',p.supplier,key(ref),opening,p.date,signature)).rows;
   check(!matches.some(n=>n.reference_key===key(ref)||(opening&&n.opening)),'DUPLICATE');
   const similar=matches.some(n=>n.issued===p.date&&n.signature===signature)||!!(p.document&&(await q(`SELECT 1 FROM document_images i JOIN document_images j USING(business_id,sha256)
      JOIN payable_notes n ON n.business_id=j.business_id AND n.document_id=j.document_id
      WHERE i.business_id=$1 AND i.document_id=$2`,p.document)).rowCount);
   if(similar)check(typeof p.exception==='string'&&p.exception.trim().length>=8,'SIMILAR');
   await q('INSERT INTO payable_notes VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',id,p.supplier,ref,key(ref),p.date,p.total,opening,signature,similar?label(p.exception):null,p.document||null,p.document?p.revision:null);
   const lots=[],products=[];
   for(const [i,l] of lines.entries()){
     if(l.pieces){
       const lot=randomUUID();
       await q(`INSERT INTO piece_lots(business_id,id,product_id,note_id,location_id,received,remaining,cost,condition)
         VALUES($1,$2,$3,$4,$5,$6,$6,$7,$8)`,lot,l.product,id,l.location,l.pieces,l.cost,l.condition);
       await q("INSERT INTO piece_entries VALUES($1,$2,$3,$4,$5,'purchase')",id,lot,i,l.pieces);
       lots.push(lot);
       continue;
     }
     if(l.newProduct!==undefined){
       const item=l.newProduct;
       check(item&&typeof item.name==='string'&&positive(item.price));
       const group=uuid(item.group);
       check((await q('SELECT 1 FROM catalog_groups WHERE business_id=$1 AND id=$2 AND version=$3',group,v[group])).rowCount,'STALE');
       const productId=randomUUID(),reason='Delivery '+ref+' · line '+(i+1);
       const create=catalogHandlers['product.create'],bind=inventoryHandlers['product.bind-sources'];
       const created=await create.apply(db,a,{...commandData,type:'product.create',payload:create.normalize({
         id:productId,name:item.name,groupId:group,priceCentsPerKg:String(item.price),active:true,aliases:[],reason
       })});
       const linked=await bind.apply(db,a,{...commandData,type:'product.bind-sources',expectedVersions:{binding:1},
         payload:bind.normalize({productId,sourceIds:[l.source],reason})});
       events.push(...created.events,...linked.events);
       products.push({line:i+1,productId,source:l.source,group,price:item.price});
     }
     const lot=randomUUID(),reference=ref+' · '+(i+1);
     await q("INSERT INTO lots(business_id,id,source_id,reference,reference_key,condition,received_grams,origin,origin_operation_id) VALUES($1,$2,$3,$4,$5,$6,$7,'purchase',$8)",lot,l.source,reference,'purchase:'+id+':'+i,l.condition,l.grams,id);
     await q('INSERT INTO stock_balances(business_id,lot_id,location_id,grams) VALUES($1,$2,$3,$4)',lot,l.location,l.grams);
     await q("INSERT INTO inventory_entries(business_id,id,operation_id,lot_id,location_id,kind,delta_grams,reason) VALUES($1,$2,$3,$4,$5,'purchase',$6,$7)",randomUUID(),id,lot,l.location,l.grams,ref);
     await q('UPDATE stock_sources SET version=version+1 WHERE business_id=$1 AND id=$2',l.source);
     await q('INSERT INTO purchase_lines VALUES($1,$2,$3,$4,$5,$6)',id,lot,l.presentation,l.species,l.cost);
     lots.push(lot);
   }
   return {id,reference:ref,total:p.total,lots,...newSources.size&&{newSources:[...newSources.values()].map(l=>l.source)},...products.length&&{products}};
 }),
 'supplier.pay':command(async(q,p,id,a,v,db)=>{
   const ref=label(p.reference);
   check(positive(p.amount)&&['cash','card','transfer'].includes(p.method));
   check(!(await q('SELECT 1 FROM supplier_payments WHERE business_id=$1 AND reference_key=$2',key(ref))).rowCount,'DUPLICATE');
   const n=(await q('SELECT balance,reference FROM outstanding_notes WHERE business_id=$1 AND id=$2',uuid(p.note))).rows[0];
   check(n&&Number(n.balance)>=p.amount,'OVERPAY');
   if(p.method==='cash')await postSupplierCash(db,a.businessId,id,p.day,p.amount,n.reference+' · '+ref,a.userId);
   await q('INSERT INTO supplier_payments(business_id,id,note_id,method,amount,reference,reference_key) VALUES($1,$2,$3,$4,$5,$6,$7)',id,p.note,p.method,p.amount,ref,key(ref));
   return {id,note:p.note,amount:p.amount,balance:Number(n.balance)-p.amount,method:p.method};
 })
};
/** @param {unknown} [query] */
export async function readPurchases(pool,actor,query={}){
 const db=await pool.connect();
 try{
   await db.query('BEGIN');
   const b=await lockActor(db, actor,['admin'], "read");
   check(b.recovery_state==='ready'&&b.recovery_generation===actor.recoveryGeneration,'STALE');
   const page=await pageKeys(db,actor,"notes",query);
   const rows=async (sql,...args)=>(await db.query(sql,[actor.businessId,...args])).rows;
   const data={
    counted:await rows(`SELECT id,name,version,EXISTS(SELECT FROM piece_stock_status WHERE business_id=$1 AND product_id=p.id AND pieces IS NOT NULL) AS opened
      FROM products p WHERE business_id=$1 AND sale_unit='piece' AND active ORDER BY name`),
    pages:{notes:page.next},
    suppliers:await rows('SELECT s.id,s.name,s.version,coalesce(t.balance,0)::text AS balance FROM suppliers s LEFT JOIN (SELECT supplier_id,sum(balance) balance FROM outstanding_notes WHERE business_id=$1 GROUP BY supplier_id) t ON t.supplier_id=s.id WHERE s.business_id=$1 ORDER BY s.name'),
    notes:await rows('SELECT id,supplier_id,reference,issued::text,total::int,balance::int,opening,document_id FROM outstanding_notes WHERE business_id=$1 AND id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],id)',page.ids),
    lines:await rows('SELECT p.note_id,p.presentation,p.species,p.cost::int,l.received_grams::int,s.name FROM purchase_lines p JOIN lots l ON l.business_id=p.business_id AND l.id=p.lot_id JOIN stock_sources s ON s.business_id=l.business_id AND s.id=l.source_id WHERE p.business_id=$1 AND p.note_id=ANY($2::uuid[])',page.ids),
    payments:await rows('SELECT note_id,reference,amount::int,method,paid_at FROM supplier_payments WHERE business_id=$1 AND note_id=ANY($2::uuid[]) ORDER BY paid_at DESC',page.ids),
    day:(await rows('SELECT id FROM register_days JOIN register_access USING(business_id,register_id) WHERE business_id=$1 AND user_id=$2 AND closed_at IS NULL',actor.userId))[0]?.id??null
   };
   data.lines.push(...await rows(`SELECT l.note_id,p.name,l.received AS pieces,l.cost::int FROM piece_lots l
     JOIN products p ON p.business_id=l.business_id AND p.id=l.product_id WHERE l.business_id=$1 AND l.note_id=ANY($2::uuid[])`,page.ids));
   await db.query('COMMIT');return data;
 }catch(e){await db.query('ROLLBACK');throw e}finally{db.release()}
}
