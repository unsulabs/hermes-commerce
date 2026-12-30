import type pg from "pg";
import {createHash} from "node:crypto";
import {OperationError,uuid,type Actor} from "./operations.js";

// Only server-owned SQL fragments. Fetch keys first, then hydrate just those records.
const definitions = {
 products:["products p","p","p.created_at",`concat_ws(' ',p.name,(SELECT string_agg(pa.alias,' ') FROM product_aliases pa WHERE pa.business_id=p.business_id AND pa.product_id=p.id))`,
 "($4::uuid IS NULL OR p.group_id=$4) AND (p.active OR EXISTS (SELECT 1 FROM memberships m WHERE m.business_id=p.business_id AND m.user_id=$5 AND m.role='admin' AND m.active))"],
 lots:["lots l","l","l.recorded_at","concat_ws(' ',l.reference,l.origin)",
 "($4::uuid IS NULL OR l.source_id=$4) AND ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM product_source_bindings p WHERE p.business_id=l.business_id AND p.product_id=$5 AND p.source_id=l.source_id))"],
 members:["(SELECT m.business_id,m.user_id id,m.role,u.email,u.display_name FROM memberships m JOIN users u ON u.id=m.user_id) a","a","timestamptz '2000-01-01 UTC'","concat_ws(' ',a.email,a.display_name,a.role)","true"],
 pending:["(SELECT r.business_id,r.user_id id,r.created_at,u.email,u.display_name FROM access_requests r JOIN users u ON u.id=r.user_id WHERE r.resolved_at IS NULL) a","a","a.created_at","concat_ws(' ',a.email,a.display_name)","true"],
 history:["product_prices p","p","p.recorded_at","concat_ws(' ',p.reason,p.amount_cents/100.0,(p.recorded_at AT TIME ZONE 'America/Mexico_City')::date)","p.product_id=$4"],
 candidates:["catalog_candidates c","c","timestamptz '2000-01-01 UTC'","concat_ws(' ',c.name,c.suggested_group,c.source_label,c.legacy_id,c.status)","true"],
 entries: ["inventory_entries e JOIN lots l ON (l.business_id,l.id)=(e.business_id,e.lot_id)",
 "e","e.recorded_at","concat_ws(' ',l.reference,e.reason,e.kind)",
 "($4::uuid IS NULL OR l.source_id=$4) AND ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM product_source_bindings p WHERE p.business_id=e.business_id AND p.product_id=$5 AND p.source_id=l.source_id))"],
 counts:["stock_counts c","c","c.recorded_at","concat_ws(' ',c.reference,c.observed_on,c.reason)","true"],
 movements:["stock_movements m","m","m.recorded_at",`concat_ws(' ',m.reference,m.performed_on,m.snapshot->>'sourceName',m.reason,m.kind,
 CASE m.kind WHEN 'gift' THEN 'regalo' WHEN 'waste' THEN 'merma' WHEN 'transfer' THEN 'traslado' ELSE 'ajuste' END)`,"true"],
 transformations:["transformations t","t","t.recorded_at","concat_ws(' ',t.reference,t.performed_on,t.reason)","true"],
 recipes:["recipes r JOIN recipe_versions v ON (r.business_id,r.id)=(v.business_id,v.recipe_id) AND v.version=1","r","v.recorded_at","r.name","true"],
 notes:["outstanding_notes n JOIN operations v ON v.business_id=n.business_id AND v.operation_id=n.id AND v.recorded_at<=$3","n","n.issued::timestamp AT TIME ZONE 'UTC'",`concat_ws(' ',n.reference,n.issued,CASE WHEN n.opening THEN 'Saldo inicial' ELSE 'Nota' END,
 (n.total/100.0)::numeric(20,2),(n.balance/100.0)::numeric(20,2),
 (SELECT string_agg(p.reference||' '||p.method,' ') FROM supplier_payments p WHERE p.business_id=n.business_id AND p.note_id=n.id))`,
 "($4::uuid IS NULL OR n.supplier_id=$4) AND ($5::uuid IS NULL OR n.document_id=$5)"],
 orders:[`(SELECT DISTINCT ON (result->>'id') business_id,(result->>'id')::uuid id,recorded_at,result
 FROM operations WHERE business_id=$1 AND command_type='order.save' AND recorded_at<=$3
 ORDER BY result->>'id',(result->>'version')::int DESC) o`,"o","o.recorded_at",
 "concat_ws(' ',o.result->>'reference',o.result->'lines')","true"]
} as const;
type Kind=keyof typeof definitions;
const invalid=():never=>{throw new OperationError('INVALID_REQUEST',400)};
const clean=(value:string)=>value.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().trim();
export async function pageKeys(db:pg.PoolClient, actor:Actor, kind:Kind, query:unknown){
 const params=(query??{}) as Record<string,unknown>;
 const get=(key:string)=>{
   const value=params[key]??'';
   if(typeof value!=='string'||value.length>512||value.includes('\0'))return invalid();
   return value;
 };
 const one=(key:string)=>get(key)?uuid(get(key)):null;
 const target=get('list');
 if(target&&target!==kind){
   const pair:Partial<Record<Kind,Kind>>={counts:'movements',movements:'counts',members:'pending',pending:'members'};
   if(target!==pair[kind])invalid();
   return {ids:[] as string[],next:null};
 }
 const q=clean(get('q'));
 if(q.length>160)invalid();
 const a=kind==='products'?one('group'):kind==='lots'?one('source'):kind==='history'?one('product'):kind==='entries'?one('source'):kind==='notes'?one('supplier'):null;
 const b=kind==='products'?actor.userId:kind==='entries'||kind==='lots'?one('product'):kind==='notes'?one('document'):null;
 const focus=one('id');
 const scope=createHash('sha256').update(JSON.stringify([actor.businessId,actor.userId,actor.sessionId,kind,q,a,b,focus])).digest('hex');
 let stamp:string|null=null,id:string|null=null,cut:string|null=null;
 if(get('cursor')){
   try{
     const bytes=Buffer.from(get('cursor'),'base64url');
     if(bytes.toString('base64url')!==get('cursor'))invalid();
     const token=JSON.parse(bytes.toString());
     if(!Array.isArray(token)||token.length!==4||token[0]!==scope||
       ![token[1],token[3]].every(v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,19)===v.slice(0,19)))invalid();
     stamp=token[1];id=uuid(token[2]);cut=token[3];
   }catch{invalid()}
 }
 const [from,alias,time,terms,where]=definitions[kind];
 const format=(s:string)=>`to_char((${s}) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
 const until=cut??(await db.query(`SELECT ${format('clock_timestamp()')} AS at`)).rows[0].at;
 // Bind the same parameter types for every query, even when a filter is absent.
 const result=await db.query(`WITH types AS (SELECT $3::timestamptz AS cutoff,$4::uuid AS filter_a,$5::uuid AS filter_b) SELECT ${alias}.id,${format(time)} AS at FROM ${from}
 WHERE ${alias}.business_id=$1 AND ${where}
 AND ($2::text='' OR strpos(translate(lower(${terms}),'áéíóúüñÁÉÍÓÚÜÑ','aeiouunaeiouun'),$2)>0)
 AND ${kind==="notes"?"true":time+" <= $3"} AND ($6::uuid IS NULL OR ${alias}.id=$6)
 AND ($7::timestamptz IS NULL OR (${time},${alias}.id)<($7,$8::uuid))
 ORDER BY ${time} DESC,${alias}.id DESC LIMIT 21`,[actor.businessId,q,until,a,b,focus,stamp,id]);
 const last=result.rows[19];
 return {ids:result.rows.slice(0,20).map(r=>String(r.id)),next:result.rows.length>20?
   Buffer.from(JSON.stringify([scope,last.at,last.id,until])).toString('base64url'):null};
}
