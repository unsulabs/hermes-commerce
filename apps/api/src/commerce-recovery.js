// Offline maintenance for a private Desktop or isolated test installation. Never an agent tool.
import {createHash,randomBytes} from 'node:crypto'
import {join,isAbsolute,dirname,basename} from 'node:path'
import {get} from 'node:http'
import {lstat,readFile,writeFile,mkdtemp} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'
import {snapshot,restoreNew} from './backup.js'
import {databasePool,assertDatabase,desktopDatabase,desktopState} from './database.js'
import {acknowledgeRecovery} from './recovery.js'
import {canonical,uuid} from './operations.js'
import {createVaultKey,sealCommerce,unsealCommerce,sourceInstance} from './commerce-vault.js'
import {recordCut,anonymousStatus,deliveryHealth} from './recovery-status.js'
import {localHealth} from './onboarding.js'
import {scheduledCut,watchCuts} from './commerce-schedule.js'

const check=(v,msg)=>{if(!v)throw Error(msg)}
const digest=data=>createHash('sha256').update(data).digest('hex')
const privateWrite=(file,data)=>writeFile(file,data,{flag:'wx',mode:0o600})
const restored=/^carniceria_restore_[0-9a-f]{32}$/
function local(value,db){
  const u=new URL(value)
  check(u.protocol==='postgresql:'&&['','localhost'].includes(u.hostname)&&u.pathname==='/'+db&&
    u.searchParams.getAll('host').length===1&&/^\/(?!\/)[^,\0]+$/.test(u.searchParams.get('host'))&&
    [...u.searchParams.keys()].every(k=>['host','port'].includes(k)),'LOCAL_SOCKET_REQUIRED')
  return u
}
async function privatePath(path,directory=false){
  const s=await lstat(path)
  check(isAbsolute(path)&&(directory?s.isDirectory():s.isFile())&&s.uid===process.getuid()&&!(s.mode&0o077),'PRIVATE_PATH_REQUIRED')
}
function purposeOf({purpose='test'}){
  check(purpose==='production'||purpose==='test','INVALID_DATABASE_PURPOSE')
  return purpose
}
async function identify(db,instance,state,purpose='test'){
  await assertDatabase(db,purpose)
  const {rows}=await db.query(`SELECT b.id AS "businessId",b.recovery_generation AS generation,
    b.recovery_state AS state,p.instance FROM businesses b LEFT JOIN hc_profiles p ON p.business_id=b.id`)
  check(rows.length===1&&rows[0].instance===instance&&instance&&rows[0].state===state,'INSTANCE_OR_STATE_MISMATCH')
  return rows[0]
}

// Compute ordered row fingerprints within PostgreSQL. Avoid loading receipts or contacts into the report.
export async function reconcile(db,media){
  await db.query("SET TIME ZONE 'UTC'")
  const {rows:[s]}=await db.query(`SELECT
    (SELECT coalesce(sum(grams),0)::text FROM stock_balances) grams,
    (SELECT count(*)::int FROM stock_balances WHERE grams IS NULL) unknown,
    (SELECT coalesce(sum(remaining),0)::text FROM piece_lots) pieces,
    (SELECT count(*)::int FROM operations) receipts,
    (SELECT count(*)::int FROM checkout_sales) sales,
    (SELECT coalesce(sum(total),0)::text FROM checkout_sales) gross,
    (SELECT count(*)::int FROM register_days WHERE closed_at IS NULL) AS "openDays",
    (SELECT coalesce(sum((reconciliation->'counted'->>'cash')::bigint),0)::text FROM register_days) AS "closedCash",
    (SELECT count(*)::int FROM documents) documents,
    (SELECT count(*)::int FROM outbox_events WHERE delivered_at IS NULL) AS "pendingEvents",
    EXISTS(SELECT FROM stock_balances b LEFT JOIN
      (SELECT business_id,lot_id,location_id,sum(delta_grams) balance FROM inventory_entries GROUP BY business_id,lot_id,location_id)e
      USING(business_id,lot_id,location_id) WHERE b.grams IS DISTINCT FROM e.balance) AS weight_error,
    EXISTS(SELECT FROM piece_lots l LEFT JOIN
      (SELECT business_id,lot_id,sum(delta) balance FROM piece_entries GROUP BY business_id,lot_id)e
      ON e.business_id=l.business_id AND e.lot_id=l.id WHERE l.remaining IS DISTINCT FROM e.balance) AS piece_error,
    EXISTS(SELECT FROM checkout_sales s JOIN operations o ON o.business_id=s.business_id AND o.operation_id=s.id
      LEFT JOIN (SELECT business_id,sale_id,sum(amount) paid FROM checkout_payments GROUP BY business_id,sale_id)p
      ON p.business_id=s.business_id AND p.sale_id=s.id
      WHERE o.command_type<>'sale' OR (o.result->>'total')::bigint IS DISTINCT FROM s.total OR s.total IS DISTINCT FROM p.paid) AS sale_error`)
  check(!s.weight_error&&!s.piece_error&&!s.sale_error,'LEDGER_MISMATCH')
  const files=(await db.query('SELECT DISTINCT business_id,sha256,bytes FROM document_images')).rows
  for(const f of files){
    check(/^[0-9a-f]{64}$/.test(f.sha256),'INVALID_IMAGE')
    const data=await readFile(join(media,uuid(f.business_id),f.sha256))
    check(data.length===f.bytes&&digest(data)===f.sha256,'IMAGE_CHECKSUM_FAILED')
  }
  const hashes={}
  const tables=await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")
  for(const {tablename:t} of tables.rows){
    check(/^[a-z_]+$/.test(t),'TABLE')
    if(['businesses','sessions','auth_challenges','refresh_tokens','recovery_reviews','hc_devices','hc_drafts'].includes(t))continue
    const filter=t==='document_readings'?' WHERE completed_at IS NOT NULL':''
    const result=await db.query(`SELECT encode(sha256(convert_to(coalesce(string_agg(h,'' ORDER BY h),''),'UTF8')),'hex') value
      FROM (SELECT encode(sha256(convert_to(row_to_json(x)::text,'UTF8')),'hex') h FROM public.${t} x${filter}) q`)
    hashes[t]=result.rows[0].value
  }
  return {summary:{...s,images:files.length},fingerprint:digest(canonical(hashes))}
}

export async function snapshotCommerce(opts){
  const {url,instance,directory,media,bin,activeName='negocio'}=opts
  const purpose=purposeOf(opts)
  check(activeName==='negocio'||restored.test(activeName),'INVALID_TARGET')
  local(url,activeName)
  // Use exactly the same repeatable-read snapshot as pg_dump, without blocking the checkout.
  let a,report,created,adminId
  const copy=await snapshot({url,purpose,directory,media,bin,inspect:async db=>{
    a=await identify(db,instance,'ready',purpose)
    const admins=await db.query(`SELECT m.user_id FROM memberships m JOIN users u ON u.id=m.user_id
      WHERE m.business_id=$1 AND m.role='admin' AND m.active AND u.active ORDER BY m.user_id LIMIT 1`,[a.businessId])
    check(admins.rowCount,'INVALID_OPERATOR')
    adminId=admins.rows[0].user_id
    created=(await db.query('SELECT transaction_timestamp() AS stamp')).rows[0].stamp.toISOString()
    report=await reconcile(db,media)
  }})
  const evidence=canonical({...report,instance,purpose,adminId,created,businessId:a.businessId,generation:a.generation,id:copy.id,manifest:copy.digest})
  await privateWrite(join(directory,copy.id,'commerce.json'),evidence)
  const result={id:copy.id,expectedDigest:digest(evidence),instance,businessId:a.businessId,adminId,created,...report}
  await recordCut(directory,result,false)
  return result
}

async function evidenceFor(opts){
  const {directory,id,expectedDigest}=opts
  const evidence=await readFile(join(directory,uuid(id),'commerce.json'))
  check(digest(evidence)===expectedDigest,'EVIDENCE_CHECKSUM_FAILED')
  const data=JSON.parse(evidence)
  check(data.id===id&&data.instance===sourceInstance(opts),'INSTANCE_MISMATCH')
  check(opts.adoptBusiness===undefined||data.businessId===opts.adoptBusiness,'BUSINESS_MISMATCH')
  check(purposeOf(data)===purposeOf(opts),'DATABASE_PURPOSE_MISMATCH')
  return data
}
async function compare(db,opts,media){
  const evidence=await evidenceFor(opts)
  const a=await identify(db,sourceInstance(opts),'review_required',purposeOf(opts))
  const report=await reconcile(db,media)
  check(a.businessId===evidence.businessId&&report.fingerprint===evidence.fingerprint&&
    canonical(report.summary)===canonical(evidence.summary),'RESTORE_MISMATCH')
  return {...a,...report}
}

async function checkAdoption(opts,admin){
  if(opts.adoptBusiness===undefined&&opts.sourceInstance===undefined)return
  sourceInstance(opts)
  const state=await desktopDatabase(opts.root,opts.instance,admin,'hc_admin')
  check(state.name==='negocio'&&state.phase==='maintenance'&&!state.inactive,'EMPTY_DESKTOP_REQUIRED')
  const active=new URL(admin)
  active.pathname='/negocio'
  const current=databasePool(active.href,1)
  try{
    await identify(current,opts.instance,'ready','production')
    const result=await current.query(`SELECT FROM hc_profiles WHERE revision=1 AND profile->>'onboarded'='false'
      AND NOT EXISTS (SELECT FROM operations) AND NOT EXISTS (SELECT FROM documents)
      AND NOT EXISTS (SELECT FROM products) AND NOT EXISTS (SELECT FROM hc_customers)
      AND NOT EXISTS (SELECT FROM suppliers) AND NOT EXISTS (SELECT FROM register_days)
      AND NOT EXISTS (SELECT FROM hc_drafts) AND NOT EXISTS (SELECT FROM import_batches)
      AND (SELECT count(*) FROM memberships)=1`)
    check(result.rowCount===1,'EMPTY_DESKTOP_REQUIRED')
  }finally{await current.end()}
}
export async function restoreCommerce(opts){
  const {adminUrl,directory,id,mediaRoot,bin,incident}=opts
  const u=local(adminUrl,'postgres')
  const data=await evidenceFor(opts)
  check(typeof incident==='string'&&incident.trim()&&incident.length<=500,'INCIDENT_REQUIRED')
  await checkAdoption(opts,u)
  const dest=await restoreNew({adminUrl,directory,id,expectedDigest:data.manifest,mediaRoot,bin,purpose:purposeOf(opts),
    incident,commerceOwner:true,desktopRoot:opts.root,instance:opts.instance})
  u.pathname='/'+dest.name
  const pool=databasePool(u.href),db=await pool.connect()
  try{
    await db.query('UPDATE hc_devices SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL')
    await db.query('UPDATE hc_drafts SET expires_at=least(expires_at,clock_timestamp()) WHERE used_at IS NULL')
    const report=await compare(db,opts,dest.media)
    return {name:dest.name,media:dest.media,...report}
  }finally{db.release();await pool.end()}
}

export async function acknowledgeCommerce(opts){
  const {adminUrl,name,mediaRoot,generation,reference,adminId,operators=[]}=opts
  const u=local(adminUrl,'postgres')
  await checkAdoption(opts,u)
  if(purposeOf(opts)==='production'){
    await desktopDatabase(opts.root,opts.instance,u,'hc_admin')
    check(mediaRoot===join(opts.root,'restored')&&opts.directory===join(opts.root,'backups'),'INVALID_TARGET')
  }
  check(restored.test(name)&&typeof reference==='string'&&reference.trim()&&reference.length<=500,'REVIEW_REQUIRED')
  u.pathname='/'+name
  const pool=databasePool(u.href),db=await pool.connect()
  try{
    check((await db.query('SELECT pg_try_advisory_lock(483150) AS ok')).rows[0].ok,'BUSY')
    const a=await compare(db,opts,join(mediaRoot,name))
    check(a.generation===uuid(generation),'STALE')
    const users=[uuid(adminId),...operators.map(uuid)]
    check(new Set(users).size===users.length,'INVALID_OPERATOR')
    await db.query('BEGIN')
    if(opts.adoptBusiness!==undefined){
      check(opts.prepareActivation===true,'ACTIVATION_REQUIRED')
      const updated=await db.query('UPDATE hc_profiles SET instance=$1 WHERE instance=$2 AND business_id=$3',
        [opts.instance,a.instance,a.businessId])
      check(updated.rowCount===1,'INSTANCE_MISMATCH')
    }
    const credentials=await mkdtemp(join(mediaRoot,'credentials-'))
    await db.query('UPDATE hc_devices SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL')
    for(const [i,user] of users.entries()){
      const token=randomBytes(32).toString('hex')
      const grant=await db.query(`INSERT INTO hc_devices(token_hash,business_id,user_id,generation)
        SELECT $1,business_id,user_id,$2 FROM memberships m JOIN users u ON u.id=m.user_id
        WHERE m.business_id=$3 AND m.user_id=$4 AND m.role=$5 AND m.active AND u.active`,
        [digest(token),generation,a.businessId,user,i?'cashier':'admin'])
      check(grant.rowCount,'INVALID_OPERATOR')
      await privateWrite(join(credentials,user+'.secret'),token)
    }
    check((await db.query(`SELECT FROM pg_roles WHERE rolname='hc_runtime' AND NOT rolsuper AND NOT rolcreatedb
      AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls`)).rowCount,'RUNTIME_ROLE_REQUIRED')
    for(const file of ['runtime-grants','hermes-grants']){
      const sql=await readFile(new URL('../../../db/'+file+'.sql',import.meta.url),'utf8')
      await db.query(sql.replaceAll(':"runtime_role"','hc_runtime'))
    }
    if(opts.prepareActivation===true){
      await privatePath(opts.root,true)
      check(mediaRoot===join(opts.root,'restored'),'INVALID_TARGET')
      const target={name,media:join(mediaRoot,name),credentials,userId:users[0],generation,instance:opts.instance,
        ...(opts.adoptBusiness===undefined?{}:{adoptBusiness:a.businessId})}
      // Exclusive creation. If the transaction fails the service cannot authenticate this descriptor.
      await privateWrite(join(opts.root,'recovered-target.json'),JSON.stringify(target))
    }
    await db.query('COMMIT')
    // Credentials stay unusable until the core records the review and releases the write gate.
    await acknowledgeRecovery(pool,purposeOf(opts),{businessId:a.businessId,userId:adminId},generation,reference)
    return {name,generation,credentials,users,state:'ready'}
  }catch(e){await db.query('ROLLBACK');throw e}
  finally{db.release(true);await pool.end()}
}

export async function automaticCommerce(opts){
  const name=opts.activeName??'negocio'
  check(name==='negocio'||restored.test(name),'INVALID_TARGET')
  local(opts.url,name)
  await privatePath(opts.directory,true)
  return scheduledCut(opts,(db,instance,state)=>identify(db,instance,state,purposeOf(opts)),snapshotCommerce)
}

function live(port){
  if(!Number.isInteger(port)||port<1||port>65535)return false
  return new Promise(resolve=>{
    // Loopback only. No bearer, redirects, query string, proxy or response logging.
    get({hostname:'127.0.0.1',port,path:'/health/live',agent:false,signal:AbortSignal.timeout(2000)},res=>{
      let text=''
      res.on('error',()=>resolve(false))
      res.on('data',chunk=>{
        if(text.length+chunk.length>256){resolve(false);res.destroy()}
        else text+=chunk
      })
      res.on('end',()=>{
        try{resolve(res.statusCode===200&&JSON.parse(text).ok===true)}catch{resolve(false)}
      })
    }).on('error',()=>resolve(false))
  })
}

async function diagnose({root,reportFile,purpose},state){
  const name=state.Recovery?.Name??'negocio'
  check(name==='negocio'||restored.test(name),'INVALID_TARGET')
  const media=name==='negocio'?join(root,'media'):join(root,'restored',name)
  const api=live(state.Port)
  let pool,actor,delivery
  try{
    const secret=join(root,'hc_runtime.secret')
    await privatePath(secret)
    const pw=await readFile(secret,'utf8')
    check(/^[a-f0-9]{64}$/.test(pw),'INVALID_SECRET')
    const uri=new URL('postgresql://hc_runtime@localhost:5432/'+name)
    uri.password=pw
    uri.searchParams.set('host',join(root,'socket'))
    local(uri.href,name)
    pool=databasePool(uri.href,1)
    if(purpose==='production')await desktopDatabase(root,state.ID,uri,'hc_runtime')
    await assertDatabase(pool,purpose)
    const {rows}=await pool.query(`SELECT b.id AS "businessId",b.recovery_generation AS generation,b.recovery_state AS database
      FROM businesses b JOIN hc_profiles p ON p.business_id=b.id WHERE p.instance=$1`,[state.ID])
    check(rows.length===1,'INSTANCE_MISMATCH')
    actor={...rows[0],role:'admin'}
    delivery=await deliveryHealth(pool,actor)
  }catch{ /* The report must remain available if the database or queue is unavailable. */ }
  finally{if(pool)await pool.end()}
  const output=anonymousStatus({api:await api,database:actor?.database,...delivery,
    ...await localHealth(media,join(root,'backups'),actor)})
  if(reportFile!==undefined){
    check(typeof reportFile==='string'&&isAbsolute(reportFile),'PRIVATE_PATH_REQUIRED')
    await privatePath(dirname(reportFile),true)
    await privateWrite(reportFile,JSON.stringify(output)+'\n')
  }
  return output
}

async function maintenance(action,path){
    await privatePath(path)
    const config=JSON.parse(await readFile(path,'utf8'))
    const {root}=config
    await privatePath(root,true)
    const state=JSON.parse(await readFile(join(root,'state.json'),'utf8'))
    const instance=state.ID
    check(instance===config.instance&&/^[a-f0-9]{32}$/.test(instance),'INSTANCE_MISMATCH')
    const production=basename(root)==='hc-desktop'
    const purpose=production?'production':'test'
    check(config.purpose===undefined||config.purpose===purpose,'DATABASE_PURPOSE_MISMATCH')
    config.purpose=purpose
    if(config.adoptBusiness!==undefined||config.sourceInstance!==undefined){
      check(['restore','unseal','acknowledge'].includes(action)&&state.Phase==='maintenance','INVALID_ADOPTION')
      sourceInstance(config)
    }
    if(production){
      const verified=await desktopState(root,instance)
      await verified.guard(join(root,'backups'),true)
    }
    if(action==='diagnose')return diagnose(config,state)
    const vaultActions={'create-key':createVaultKey,seal:sealCommerce,unseal:unsealCommerce}
    if(Object.hasOwn(vaultActions,action)){
      check(typeof config.vault==='string'&&isAbsolute(config.vault),'PRIVATE_PATH_REQUIRED')
      return vaultActions[action]({...config,directory:join(root,'backups'),simulateVolume:false})
    }else{
    const role=['snapshot','auto'].includes(action)?'hc_owner':'hc_admin'
    const file=join(root,role+'.secret')
    await privatePath(file)
    const pw=await readFile(file,'utf8')
    check(/^[a-f0-9]{64}$/.test(pw),'INVALID_SECRET')
    const conn='postgresql://'+role+':'+pw+'@localhost:5432/'
    const socket='?host='+encodeURIComponent(join(root,'socket'))
    const commands={auto:automaticCommerce,snapshot:snapshotCommerce,restore:restoreCommerce,acknowledge:acknowledgeCommerce}
    check(Object.hasOwn(commands,action),'INVALID_ACTION')
    const activeName=state.Recovery?.Name??'negocio'
    check(config.activeName===undefined||config.activeName===activeName,'INVALID_TARGET')
    check(activeName==='negocio'||restored.test(activeName),'INVALID_TARGET')
    const media=activeName==='negocio'?join(root,'media'):join(root,'restored',activeName)
    if(production){
      const uri=new URL(conn+(role==='hc_owner'?activeName:'postgres')+socket)
      const verified=await desktopDatabase(root,instance,uri,role)
      check(verified.name===activeName,'INVALID_TARGET')
      if(role==='hc_owner')await verified.guard(media,true)
    }
    return commands[action]({...config,activeName,simulateVolume:false,url:conn+activeName+socket,adminUrl:conn+'postgres'+socket,
      media,directory:join(root,'backups'),mediaRoot:join(root,'restored'),bin:process.env.HC_PG_BIN})
    }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const [, ,action,path]=process.argv
    if(action==='watch')await watchCuts(()=>maintenance('auto',path))
    else{
      const result=await maintenance(action,path)
      console.log(JSON.stringify(result))
      if(action==='auto'&&result.failures>0)process.exitCode=1
    }
  }catch(error){
    console.error(/^[A-Z_]+$/.test(error.message)?error.message:'RECOVERY_FAILED')
    process.exitCode=1
  }
}
