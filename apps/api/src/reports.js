import {lockActor,OperationError} from "./operations.js";
const methods=["cash","card","transfer"];
const sum=(a,fn)=>a.reduce((n,x)=>n+fn(x),0);
const date=v=>typeof v==="string"&&/^\d{4}-\d\d-\d\d$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().startsWith(v);
export function tracePurchases(roots,processes,balances,movements,sales){
 const lineage=new Map(roots.map(r=>[r.lot,new Set([r.lot])]));
 const next=new Map(processes.flatMap(p=>p.outputs.map(id=>[id,p])));
 function parents(id){
   if(lineage.has(id))return lineage.get(id);
   const p=next.get(id);
   const ids=p?new Set(p.inputs.flatMap(x=>[...parents(x)])):new Set([id]);
   lineage.set(id,ids);return ids;
 }
 for(const id of next.keys())parents(id);
 // Split a commercial line by grams, never by the number of lots.
 // Largest remainder assigns each cent once. Mixed preparations retain pending value.
 const attributed=new Map(roots.map(r=>[r.lot,{cuts:[],uncertain:new Set()}]));
 for(const sale of sales){
   if(sale.voided)continue;
   for(const line of sale.lines){
     const weights=new Map(),affected=new Set();
     let ambiguous=false;
     for(const a of line.allocations){
       const ids=parents(a.lot);
       for(const id of ids)affected.add(id);
       if(ids.size!==1){ambiguous=true;continue}
       const [id]=ids;
       weights.set(id,(weights.get(id)??0)+a.grams);
     }
     if(ambiguous||!line.grams||sum([...weights.values()],g=>g)!==line.grams){
       for(const id of affected)attributed.get(id)?.uncertain.add(sale.id);
       continue;
     }
     const portions=[...weights].map(([id,grams])=>{
       const numerator=BigInt(line.amount)*BigInt(grams),denominator=BigInt(line.grams);
       return {id,grams,amount:Number(numerator/denominator),rest:Number(numerator%denominator)};
     }).sort((a,b)=>b.rest-a.rest||a.id.localeCompare(b.id));
     const extra=line.amount-sum(portions,p=>p.amount);
     portions.forEach(({id,grams,amount},i)=>attributed.get(id)?.cuts.push({
        sale:sale.id,product:line.product,name:line.name,grams,price:line.price,amount:amount+Number(i<extra)
     }));
   }
 }
 return roots.map(r=>{
   const belongs=id=>parents(id).has(r.lot);
   const lots=balances.filter(l=>belongs(l.lot));
   const mixed=lots.some(l=>parents(l.lot).size>1);
   const related=processes.filter(p=>p.inputs.some(belongs));
   const {cuts,uncertain:open}=attributed.get(r.lot);
   const uncertain=[...open];
   const byName=new Map();
   for(const c of cuts){
    const row=byName.get(c.product??c.name)??{name:c.name,grams:0,amount:0};
    row.grams+=c.grams;row.amount+=c.amount;byName.set(c.product??c.name,row);
   }
   const pending=!lots.length||mixed||uncertain.length>0||lots.some(l=>l.grams===null);
   const balance=pending?null:sum(lots,l=>l.grams);
   const recovered=sum(cuts,c=>c.amount),mov=movements.filter(m=>belongs(m.lot));
   const gifts=sum(mov.filter(m=>m.kind==="gift"),m=>m.grams);
   const loss=sum(mov.filter(m=>m.kind==="waste"),m=>m.grams)+sum(related,p=>p.loss);
   const reconciled=!pending&&balance===0&&r.grams===sum(cuts,c=>c.grams)+gifts+loss;
   const cost=r.cost+(r.additionalCost??0);
   return {...r,cuts,uncertain,pending:pending||balance===0&&!reconciled,balance,related,lots,recovered,
     byWeight:[...byName.values()].sort((a,b)=>b.grams-a.grams),byRevenue:[...byName.values()].sort((a,b)=>b.amount-a.amount),
     gifts:mixed?null:gifts,loss:mixed?null:loss,remainingCost:pending?null:Math.max(0,cost-recovered),
     excess:pending?null:Math.max(0,recovered-cost),
     grossProfit:reconciled&&r.additionalCost!=null?recovered-r.cost-r.additionalCost:null};
 });
}
export async function readReport(pool,actor,{from,to,product=""}){
 if(!date(from)||!date(to)||from>to||typeof product!=="string"||product.length>120)throw new OperationError("INVALID",400);
 const db=await pool.connect();
 try{
   await db.query("BEGIN");
   const b=await lockActor(db,actor,["admin"]);
   if(b.recovery_state!=="ready"||b.recovery_generation!==actor.recoveryGeneration)throw new OperationError("STALE");
   const q=async(sql,...params)=>(await db.query(sql,[actor.businessId,...params])).rows;
   const sales=await q(`SELECT s.id,s.lines,s.total::int,s.recorded_at AS registered,d.original->>'date' AS printed,
     to_char(r.opened_at AT TIME ZONE 'America/Mexico_City','YYYY-MM-DD') AS day,
     coalesce(c.result->'settlement',o.result->'settlement') AS settlement,
     coalesce((c.result->>'voided')::boolean,false) AS voided,
     coalesce(c.result->'payments',(SELECT jsonb_object_agg(p.method,p.amount) FROM checkout_payments p WHERE p.business_id=s.business_id AND p.sale_id=s.id)) AS payments
     FROM checkout_sales s JOIN operations o ON o.business_id=s.business_id AND o.operation_id=s.id
     JOIN checkout_drafts d ON d.business_id=s.business_id AND d.id=s.draft_id
     JOIN register_days r ON r.business_id=s.business_id AND r.id=s.day_id
     LEFT JOIN LATERAL (SELECT result FROM operations WHERE business_id=$1 AND command_type='correctSale' AND result->>'sale'=s.id::text ORDER BY recorded_at DESC LIMIT 1)c ON true
     WHERE s.business_id=$1 ORDER BY s.recorded_at DESC`);
   const range=d=>d>=from&&d<=to;
   const matches=l=>l.name.toLowerCase().includes(product.toLowerCase());
   const tickets=sales.filter(s=>range(s.day)&&s.lines.some(matches));
   const net=tickets.filter(s=>!s.voided);
   const lines=net.flatMap(s=>s.lines.filter(matches).map(l=>({...l,sale:s.id})));
   const payments=Object.fromEntries(methods.map(m=>[m,{
     nominal:sum(net,s=>s.payments[m]||0),actual:sum(net,s=>s.settlement.actual[m]),delta:sum(net,s=>s.settlement.delta[m])
   }]));
   const debt=await q(`SELECT n.id,n.reference,s.name,n.issued::text,n.total::int,n.balance::int,n.opening,
     CASE WHEN n.issued<=$2::date THEN (n.total-coalesce((SELECT sum(amount) FROM supplier_payments p WHERE p.business_id=n.business_id AND p.note_id=n.id AND (p.paid_at AT TIME ZONE 'America/Mexico_City')::date<=$2::date),0))::int ELSE 0 END AS historical
     FROM outstanding_notes n JOIN suppliers s ON n.business_id=s.business_id AND s.id=n.supplier_id WHERE n.business_id=$1`,to);
   const roots=await q(`SELECT p.lot_id AS lot,p.presentation,p.species,p.cost::int,n.reference,n.issued::text,l.received_grams::int AS grams,s.name,
     (c.result->>'amount')::int AS "additionalCost",(c.result->>'version')::int AS "costVersion",c.result->>'reason' AS "costReason"
    FROM purchase_lines p JOIN payable_notes n ON n.business_id=p.business_id AND n.id=p.note_id
    LEFT JOIN LATERAL (SELECT result FROM operations WHERE business_id=p.business_id AND command_type='channel.cost' AND result->>'lot'=p.lot_id::text ORDER BY recorded_at DESC LIMIT 1)c ON true
    JOIN lots l ON l.business_id=p.business_id AND l.id=p.lot_id JOIN stock_sources s ON s.business_id=p.business_id AND s.id=l.source_id
    WHERE p.business_id=$1`);
   const processes=await q(`SELECT t.id,t.reference,t.loss_grams::int AS loss,
    ARRAY(SELECT lot_id FROM transformation_inputs i WHERE i.business_id=t.business_id AND i.transformation_id=t.id) inputs,
    ARRAY(SELECT lot_id FROM transformation_outputs o WHERE o.business_id=t.business_id AND o.transformation_id=t.id) outputs
    FROM transformations t WHERE t.business_id=$1`);
   const lots=await q(`SELECT l.id lot,s.name,b.grams::int FROM lots l JOIN stock_sources s ON s.business_id=l.business_id AND s.id=l.source_id JOIN stock_balances b ON b.business_id=l.business_id AND b.lot_id=l.id WHERE l.business_id=$1`);
   const movements=await q("SELECT id,kind,reference,performed_on::text AS day,lot_id AS lot,grams::int FROM stock_movements WHERE business_id=$1");
  // A transfer has two ledger entries but one physical move. Keep pieces
  // separate so existing mass summaries never count a unit as a gram.
  const pieceMovements=await q(`SELECT o.operation_id AS id,o.result->>'kind' AS kind,
    o.result->>'reference' AS reference,o.result->>'date' AS day,o.result->>'lotId' AS lot,
    o.result->>'destinationLotId' AS "destinationLotId", (o.result->>'pieces')::int AS pieces,
    p.name FROM operations o JOIN products p ON p.business_id=o.business_id
    AND p.id::text=o.result->>'productId' WHERE o.business_id=$1 AND o.command_type='piece.move'
    AND o.result->>'date' BETWEEN $2 AND $3 ORDER BY o.recorded_at DESC,o.operation_id`,from,to);
   const cash=await q(`SELECT e.operation_id AS id,e.delta::int,e.reason,coalesce(o.result->>'registerMethod','cash') AS method,
     to_char(d.opened_at AT TIME ZONE 'America/Mexico_City','YYYY-MM-DD') AS day FROM register_entries e
     JOIN operations o ON e.business_id=o.business_id AND e.operation_id=o.operation_id
     JOIN register_days d ON d.business_id=e.business_id AND d.id=e.day_id WHERE e.business_id=$1`);
   const gross=sum(tickets,s=>s.total),total=sum(net,s=>s.total);
   const result={from,to,product,tickets,lines,payments,gross,adjustment:total-gross,total,
     grams:sum(lines,l=>l.grams??0),pieces:sum(lines,l=>l.pieces??0),lineTotal:sum(lines,l=>l.amount),debt,currentDebt:sum(debt,n=>n.balance),
     historicalDebt:sum(debt,n=>n.historical),purchases:debt.filter(n=>range(n.issued)&&!n.opening),
     cash:cash.filter(m=>range(m.day)),movements:movements.filter(m=>range(m.day)),pieceMovements:pieceMovements.filter(matches),
     channels:tracePurchases(roots,processes,lots,movements,sales).filter(r=>range(r.issued))};
   await db.query("COMMIT");return result;
 }catch(e){await db.query("ROLLBACK");throw e}finally{db.release()}
}
