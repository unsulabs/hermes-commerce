import type pg from "pg";
import {compatibleSource, ownSource, resolveOrigin} from "@carniceria/domain";
import {commerce} from "@carniceria/contracts";

export async function explicitOrigins(db:pg.PoolClient,business:string){
  const result=await db.query("SELECT profile->>'sector' AS sector FROM hc_profiles WHERE business_id=$1",[business]);
  if(!result.rowCount)return false;
  const sector=result.rows[0].sector as keyof typeof commerce.templates;
  return commerce.templates[sector]?.lotPolicy==="explicit";
}

// Keep the business-wide inventory separate from commercial groups.
export async function saleOrigins(db:pg.PoolClient,business:string,sector?:keyof typeof commerce.templates){
  // Onboarding checks the proposed sector within the same transaction, before it is saved.
  const explicit=sector===undefined?await explicitOrigins(db,business):commerce.templates[sector].lotPolicy==="explicit";
  const {rows}=await db.query<{id:string;name:string;held:boolean;documented:boolean;total:string|null;verified:string}>(`
    SELECT s.id,s.name,t.total_grams::text AS total,
      coalesce(bool_or(l.id IS NOT NULL AND b.grams IS DISTINCT FROM 0),false) AS held,
      coalesce(bool_or(l.origin IN ('purchase','production')),false) AS documented,
      coalesce(sum(b.grams) FILTER (WHERE s.opening_documented AND b.grams>0
        AND coalesce(b.current_condition,l.condition)<>'unknown'),0)::text AS verified
    FROM stock_sources s JOIN inventory_source_totals t ON (t.business_id,t.id)=(s.business_id,s.id)
    LEFT JOIN lots l ON (l.business_id,l.source_id)=(s.business_id,s.id)
    LEFT JOIN stock_balances b ON (b.business_id,b.lot_id)=(l.business_id,l.id)
    WHERE s.business_id=$1 GROUP BY s.id,s.name,s.opening_documented,t.total_grams`,[business]);
  const resolve=(name:string,family:string,links:string[],version=1)=>{
    if(explicit)return links.length===1?rows.find(s=>s.id===links[0]):undefined;
    // An administrator explicitly removing a binding suppresses inferred origins.
    if(!links.length&&version>1)return;
    const resolved=resolveOrigin(name,family,links,rows);
    return rows.find(s=>s.id===resolved?.id);
  };
  return Object.assign(resolve,{origins:rows.map(({id:source,name,held,documented})=>({source,name,held,documented}))});
}

// A positive or uncounted balance blocks switching a cut to shared stock.
// Fetch once per transaction, including lots that are not yet eligible for sale.
export async function sourcePolicy(db:pg.PoolClient,business:string){
  if(await explicitOrigins(db,business))return (_product:string,_family:string,_source:string)=>null;
  const held=(await db.query<{name:string}>(`SELECT DISTINCT s.name FROM stock_sources s
    JOIN lots l ON (l.business_id,l.source_id)=(s.business_id,s.id)
    JOIN stock_balances b ON (b.business_id,b.lot_id)=(l.business_id,l.id)
    WHERE s.business_id=$1 AND b.grams IS DISTINCT FROM 0`,[business])).rows;
  return (product:string,family:string,source:string)=>{
    if(!compatibleSource(product,family,source))return "SOURCE";
    if(!ownSource(product,source)&&held.some(row=>ownSource(product,row.name)))return "OWN_STOCK";
    return null;
  };
}
