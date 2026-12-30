import {identifyTicket} from "@carniceria/domain";
import {createHash,randomUUID} from 'node:crypto';
import type pg from 'pg';
import {OperationError,lockActor,type Actor} from './operations.js';

type Image = {slot:number;sha256:string};
type Task = {id:string;version:number;generation:string;purpose:string;lease:string;images:Image[]};
type Extract = {printedMinute?:string|null;lines?:{nombre:string;precio:number;gramos?:number;importe?:number}[];date:string|null;reference:string|null;issuer:string|null;kind:string};

// Completed OCR is immutable. Reinterpret only the original single-page sale text,
// preserving the stored hashes and duplicate warnings without sending the image again.
export async function recoverReading(result:any){
  if(result?.kind!=='uncertain'||result.pages?.length!==1||result.hashes?.length!==1||
     result.duplicates?.length!==0||result.overlaps?.length!==0||!result.pages[0].reason||
     result.pages[0].fragments?.length!==0||typeof result.pages[0].text!=='string')return result;
  const reader=await import(new URL('../../../scripts/field/local-ticket.mjs',import.meta.url).href);
  const sale=reader.recoverScale(result.pages[0].text);
  if(!sale)return result;
  const lines=sale.lineas;
  const paperKey=result.date&&result.issuer&&result.printedMinute
    ? createHash('sha256').update(JSON.stringify([result.issuer,result.date,result.printedMinute,
      lines.map((l:any)=>[l.nombre.toUpperCase(),"piezas" in l?"piece:"+l.piezas:l.gramos,l.precio,l.importe])])).digest('hex'):null;
  return {...result,kind:'sale',lines,total:sale.total,mixed:false,paperKey,provider:'local-checked'};
}

export async function claim(db:pg.PoolClient,a:Actor,id:string,version:number,purpose:string){
  const b=await lockActor(db,a);
  if(b.recovery_state!=='ready')throw new OperationError('RECOVERY_REQUIRED');
  const images:Image[]=(await db.query(
    'SELECT DISTINCT ON(slot) slot,sha256 FROM document_images WHERE business_id=$1 AND document_id=$2 ORDER BY slot,revision DESC',
    [a.businessId,id])).rows;
  if(!images.length||images.some((im,i)=>im.slot!==i+1))throw new OperationError('DOCUMENT_INCOMPLETE');
  const task:Task={id,version,generation:b.recovery_generation,purpose,lease:randomUUID(),images};
  const args=[a.businessId,id,version,task.generation];
  const take=await db.query(`INSERT INTO document_readings (business_id,document_id,revision,generation,actor_id,lease,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '3 minutes')
    ON CONFLICT (business_id,document_id,revision,generation) DO UPDATE SET
    actor_id=excluded.actor_id,lease=excluded.lease,expires_at=excluded.expires_at
    WHERE document_readings.completed_at IS NULL AND document_readings.expires_at<=clock_timestamp()`,
    [...args,a.userId,task.lease]);
  if(take.rowCount)return {task};
  const prior=await db.query('SELECT result FROM document_readings WHERE business_id=$1 AND document_id=$2 AND revision=$3 AND generation=$4',args);
  if(prior.rows[0]?.result)return {result:purpose==='sale'?await recoverReading(prior.rows[0].result):prior.rows[0].result};
  throw new OperationError('READING_BUSY');
}

export async function publish(db:pg.PoolClient,a:Actor,task:Task,extracted:Extract){
  const b=await lockActor(db,a);
  if(b.recovery_state!=='ready'||b.recovery_generation!==task.generation)
    throw new OperationError('STALE');
  const products=(await db.query(`SELECT id,name,coalesce(price_cents_per_piece,price_cents_per_kg)::float8 price,(SELECT name FROM catalog_groups WHERE business_id=p.business_id AND id=p.group_id) family,
    ARRAY(SELECT alias FROM product_aliases WHERE business_id=$1 AND product_id=p.id) aliases
    FROM products p WHERE business_id=$1 AND active`,[a.businessId])).rows;
  const lines=extracted.lines?.map(l=>{
    const {candidates,product}=identifyTicket(l.nombre,l.precio,products);
    return {...l,candidates:candidates.map(p=>({id:p.id,name:p.name,price:p.price})),suggestion:product?.id??null};
  });
  const args=[a.businessId,task.id,task.version,task.generation];
  // A scale's all-zero reference is not a folio. A matching paper is
  // reviewable only, never automatically discarded.
  const paperKey=extracted.kind==='sale'&&extracted.lines?.length&&extracted.date&&extracted.issuer&&extracted.printedMinute
    ? createHash('sha256').update(JSON.stringify([extracted.issuer,extracted.date,extracted.printedMinute,
      extracted.lines.map(l=>[l.nombre.toUpperCase(),"piezas" in l?"piece:"+l.piezas:l.gramos,l.precio,l.importe])])).digest('hex'):null;
  const matched=await db.query(`SELECT EXISTS(SELECT 1 FROM document_readings r
    JOIN documents d ON d.business_id=r.business_id AND d.id=r.document_id AND d.version=r.revision
    WHERE r.business_id=$1 AND r.document_id<>$2 AND r.completed_at IS NOT NULL AND d.state='open'
    AND (r.result->'hashes' ?| $3::text[] OR r.result->>'paperKey'=$7 OR
      (r.result->>'reference'=$4 AND r.result->>'issuer'=$5 AND r.result->>'date'=$6))) AS repeated`,
    [a.businessId,task.id,task.images.map(i=>i.sha256),/^0+$/.test(extracted.reference??"")?null:extracted.reference,extracted.issuer,extracted.date,paperKey]);
  const result={...extracted,lines,paperKey,hashes:task.images.map(i=>i.sha256),repeated:matched.rows[0].repeated};
  const saved=await db.query(`UPDATE document_readings SET result=$7,completed_at=clock_timestamp()
    WHERE business_id=$1 AND document_id=$2 AND revision=$3 AND generation=$4 AND actor_id=$5
    AND lease=$6 AND expires_at>clock_timestamp() AND completed_at IS NULL
    AND EXISTS(SELECT 1 FROM documents d WHERE d.business_id=$1 AND d.id=$2 AND d.version=$3 AND d.state='open')`,
    [...args,a.userId,task.lease,result]);
  if(!saved.rowCount)throw new OperationError('STALE');
  return result;
}

export async function withDay(db:pg.PoolClient,business:string,result:Extract|null,userId:string){
  if(!result)return null;
  const day=await db.query("SELECT to_char(opened_at AT TIME ZONE 'America/Mexico_City','YYYY-MM-DD') AS date FROM register_days JOIN register_access USING(business_id,register_id) WHERE business_id=$1 AND user_id=$2 AND closed_at IS NULL",[business,userId]);
  return {...result,reviewDate:!result.date||day.rows[0]?.date!==result.date};
}
