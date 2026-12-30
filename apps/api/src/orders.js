import {pageKeys} from "./pages.js";
import {lockActor,OperationError,uuid} from "./operations.js";
import {createHash} from "node:crypto";
function check(ok,code="ORDER_INVALID"){if(!ok)throw new OperationError(code)}
async function list(db,business,ids=null){
 return (await db.query(`WITH latest AS (
  SELECT DISTINCT ON(result->>'id') result,recorded_at FROM operations WHERE business_id=$1 AND command_type='order.save' AND ($2::uuid[] IS NULL OR (result->>'id')::uuid=ANY($2))
  ORDER BY result->>'id',(result->>'version')::int DESC
 ) SELECT l.result,s.id AS sale FROM latest l LEFT JOIN checkout_sales s
 ON s.business_id=$1 AND s.draft_id::text=l.result->>'draft'
 ORDER BY array_position($2::uuid[],(l.result->>'id')::uuid),l.recorded_at DESC,l.result->>'id' DESC`,[business,ids])).rows.map(r=>({...r.result,sale:r.sale}));
}
/** @param {unknown} [query] */
export async function readOrders(pool,actor,query=undefined){
 const db=await pool.connect();
 try{
   await db.query("BEGIN");
   const b=await lockActor(db, actor,["admin","cashier"], "read");
   check(b.recovery_state==="ready"&&b.recovery_generation===actor.recoveryGeneration,"STALE");
   const page=query===undefined?null:await pageKeys(db,actor,"orders",query);
   const orders=await list(db,actor.businessId,page?.ids);
   await db.query("COMMIT");return {orders,pages:{orders:page?.next??null}};
 }catch(e){await db.query("ROLLBACK");throw e}finally{db.release()}
}
/** @type {Record<string,import('./operations.js').Handler>} */
export const orderHandlers={
 "channel.cost":{roles:["admin"],normalize:v=>v,async apply(db,a,c){
   const p=c.payload;
   check(Number.isSafeInteger(p.amount)&&p.amount>=0&&p.amount<=1e9&&typeof p.reason==="string"&&p.reason.trim().length>=5&&p.reason.length<=180);
   check((await db.query("SELECT 1 FROM purchase_lines WHERE business_id=$1 AND lot_id=$2",[a.businessId,uuid(p.lot)])).rowCount);
   const prior=(await db.query("SELECT count(*)::int n FROM operations WHERE business_id=$1 AND command_type='channel.cost' AND result->>'lot'=$2",[a.businessId,p.lot])).rows[0].n;
   check((c.expectedVersions.cost??0)===prior,"STALE");
   const result={lot:p.lot,amount:p.amount,reason:p.reason.trim(),version:prior+1};
   return {result,audit:result};
 }},
 "order.save":{roles:["admin","cashier"],normalize:v=>v,async apply(db,a,c){
   const p=c.payload,b=a.businessId,old=p.id?(await list(db,b,[uuid(p.id)]))[0]:null;
   check(p.id?old&&old.version===c.expectedVersions.order&&!old.cancelled:p.action==="save","STALE");
   const result=old?{...old,version:old.version+1}:{id:c.operationId,version:1,status:"pending"};
   delete result.sale;
   if(p.action==="save"){
     check(!old?.draft&&old?.status!=="delivered"&&typeof p.reference==="string"&&p.reference.trim()&&p.reference.length<=100);
     result.reference=p.reference.trim();
     const matches=await db.query(`SELECT 1 FROM (
       SELECT DISTINCT ON (result->>'id') result FROM operations
       WHERE business_id=$1 AND command_type='order.save' AND result->>'id'<>$2
       ORDER BY result->>'id',(result->>'version')::int DESC
     ) latest WHERE lower(result->>'reference')=lower($3) LIMIT 1`,[b,result.id,result.reference]);
     check(!matches.rowCount,"DUPLICATE");
     check(Array.isArray(p.lines)&&p.lines.length>0&&p.lines.length<=100);
     result.lines=[];
     for(const line of p.lines){
       check(line && typeof line.product==="string");
       const product=(await db.query(`SELECT id,name,sale_unit,
         coalesce(price_cents_per_kg,price_cents_per_piece)::float8 AS price
         FROM products WHERE business_id=$1 AND id=$2 AND active`,[b,uuid(line.product)])).rows[0];
       check(product?.price>0);
       const piece=product.sale_unit==="piece",qty=piece?line.pieces:line.grams;
       check((piece?line.grams:line.pieces)===undefined&&Number.isSafeInteger(qty)&&qty>0&&qty<=1e9);
       const raw=product.price*qty;
       check(Number.isSafeInteger(raw));
       const amount=piece?raw:Math.floor((raw+500)/1000);check(amount>0&&amount<=1e9);
       result.lines.push({product:product.id,nombre:product.name,...(piece?{piezas:qty}:{gramos:qty}),precio:product.price,importe:amount});
     }
     result.total=result.lines.reduce((s,l)=>s+l.importe,0);check(result.total<=1e9);
   }else if(p.action==="prepare"){check(old.status==="pending");result.status="preparing"}
   else if(p.action==="deliver"){check(old.status==="preparing");result.status="delivered"}
   else if(p.action==="cancel"){check(!old.draft&&old.status!=="delivered");result.cancelled=true}
   else if(p.action==="checkout"){
     check(!old.draft&&!old.sale,"DUPLICATE");
     result.draft=c.operationId;
     const original={order:old.id,reference:old.reference,lineas:old.lines,total:old.total};
     await db.query("INSERT INTO checkout_drafts VALUES($1,$2,$3,$4,now())",[b,result.draft,createHash("sha256").update("order:"+old.id).digest("hex"),original]);
   }else check(false);
   return {result,audit:result};
 }}
};
