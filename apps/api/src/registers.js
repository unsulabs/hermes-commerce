import {lockActor,OperationError,uuid} from './operations.js';

function ensure(ok,code='INVALID'){
  if(!ok)throw new OperationError(code);
}

export const registerHandlers={
  'register.create':{
    roles:['admin'],
    normalize(p){
      ensure(typeof p?.name==='string'&&p.name.trim()&&p.name.length<=80);
      return {id:uuid(p.id),name:p.name.trim(),locationId:uuid(p.locationId)};
    },
    async apply(db,a,{payload:p}){
      const b=a.businessId;
      const first=(await db.query('SELECT 1 FROM cash_registers WHERE business_id=$1 AND id<>$1',[b])).rowCount===0;
      // The switch to explicit assignments must not strand an open shift.
      if(first)ensure(!(await db.query('SELECT FROM register_days WHERE business_id=$1 AND closed_at IS NULL',[b])).rowCount,'REGISTER_OPEN');
      const inserted=await db.query(`INSERT INTO cash_registers(business_id,id,name,location_id)
        SELECT $1,$2,$3,id FROM locations WHERE business_id=$1 AND id=$4 ON CONFLICT DO NOTHING`,
        [b,p.id,p.name,p.locationId]);
      ensure(inserted.rowCount,'REGISTER_INVALID');
      if(first)await db.query(`INSERT INTO register_assignments
        SELECT business_id,user_id,business_id,version FROM memberships WHERE business_id=$1 AND active`,[b]);
      return {result:p,audit:p};
    }
  },
  'register.assign':{
    roles:['admin'],
    normalize(p){
      return {userId:uuid(p?.userId),registerId:p.registerId===null?null:uuid(p.registerId),
        previousRegisterId:p.previousRegisterId===null?null:uuid(p.previousRegisterId)};
    },
    async apply(db,a,{payload:p}){
      const args=[a.businessId,p.userId];
      const current=(await db.query(`SELECT r.*,m.version FROM register_access r JOIN memberships m USING(business_id,user_id)
        WHERE business_id=$1 AND user_id=$2`,args)).rows[0];
      ensure(current?.multiple&&current.register_id===p.previousRegisterId,'STALE');
      if(p.registerId!==null){
        ensure((await db.query('SELECT 1 FROM cash_registers WHERE business_id=$1 AND id=$2',[a.businessId,p.registerId])).rowCount,'REGISTER_INVALID');
        if(current.role==='cashier')ensure(!(await db.query(`SELECT 1 FROM register_access
          WHERE business_id=$1 AND user_id<>$2 AND register_id=$3 AND role='cashier'`,[...args,p.registerId])).rowCount,'REGISTER_OCCUPIED');
        await db.query(`INSERT INTO register_assignments VALUES($1,$2,$3,$4)
          ON CONFLICT(business_id,user_id) DO UPDATE SET register_id=$3,membership_version=$4`,[...args,p.registerId,current.version]);
      }else await db.query('DELETE FROM register_assignments WHERE business_id=$1 AND user_id=$2',args);
      return {result:p,audit:p};
    }
  }
};

export async function readRegisters(pool,a,{date}={}){
  ensure(!date||/^\d{4}-\d\d-\d\d$/.test(date));
  const db=await pool.connect();
  try{
    await db.query('BEGIN');
    const business=await lockActor(db,a,['admin'],'read');
    ensure(business.recovery_state==='ready'&&business.recovery_generation===a.recoveryGeneration,'STALE');
    const rows=async(sql,...args)=>(await db.query(sql,[a.businessId,...args])).rows;
    const registers=await rows(`SELECT c.id,c.name,c.location_id AS "locationId",d.id AS day,d.opening::int
      FROM cash_registers c LEFT JOIN register_days d ON d.business_id=c.business_id
      AND d.register_id=c.id AND d.closed_at IS NULL WHERE c.business_id=$1 ORDER BY c.name`);
    const assignments=await rows(`SELECT user_id AS "userId",role,register_id AS "registerId"
      FROM register_access WHERE business_id=$1 ORDER BY user_id`);
    const closures=await rows(`SELECT id,register_id AS "registerId",opening::int,reconciliation
      FROM register_days WHERE business_id=$1 AND closed_at IS NOT NULL AND
      (opened_at AT TIME ZONE 'America/Mexico_City')::date=coalesce($2::date,(now() AT TIME ZONE 'America/Mexico_City')::date)
      ORDER BY closed_at,id`,date||null);
    const totals={opening:0,sales:0,cash:0,card:0,transfer:0,countedCash:0};
    for(const {opening,reconciliation:r} of closures){
      totals.opening+=opening;
      totals.sales+=r.sales;
      totals.countedCash+=r.counted.cash;
      for(const method of ['cash','card','transfer'])totals[method]+=r.expected[method];
    }
    await db.query('COMMIT');
    return {registers,assignments,closures,totals};
  }catch(e){
    await db.query('ROLLBACK');
    throw e;
  }finally{db.release()}
}
