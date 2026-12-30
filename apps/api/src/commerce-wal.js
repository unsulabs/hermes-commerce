// Physical recovery rehearsal for a disposable cluster only. Never invoked by the running ERP.
import {randomUUID} from 'node:crypto'
import {join,dirname} from 'node:path'
import {link,lstat,mkdir,open,readFile,realpath,rename,rm,writeFile} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'
import {setTimeout as wait} from 'node:timers/promises'
import {checksum,transfer} from './commerce-vault.js'
import {assertDatabase} from './database.js'
import {beginRecovery} from './recovery.js'
import {uuid,canonical} from './operations.js'

const check=(ok,msg='WAL_INVALID')=>{if(!ok)throw Error(msg)}
const hash=/^[a-f0-9]{64}$/
const segment=/^[A-F0-9]{24}(?:\.[A-F0-9]{8}\.backup)?$/
function labOnly(root){
  check(/^\/tmp\/hc\.\w+\/artifacts\/wal-[a-zA-Z0-9]+$/.test(root)&&dirname(root)===process.env.TEST_ARTIFACT_DIR,'WAL_LAB_ONLY')
}
async function context(root,run){
  labOnly(root)
  const path=join(root,'offline.key'),vault=join(root,'vault')
  for(const p of [root,vault,path]){
    const s=await lstat(p)
    check(s.uid===process.getuid()&&!(s.mode&0o077)&&(p===path?s.isFile()&&s.nlink===1&&s.size===32:s.isDirectory()))
  }
  const key=await readFile(path)
  try{return await run(key,vault)}finally{key.fill(0)}
}
async function sync(path){
  const file=await open(path,'r')
  try{await file.sync()}finally{await file.close()}
}
async function put(key,vault,name,source){
  const target=join(vault,name),tmp=join(vault,'.'+randomUUID()),aad='physical/'+name
  const expected=await checksum(source)
  try{
    await transfer(source,tmp,key,aad,true)
    await sync(tmp)
    check(await transfer(tmp,null,key,aad,false)===expected,'WAL_VERIFY_FAILED')
    try{await link(tmp,target)}catch(e){
      if(e.code!=='EEXIST')throw e
      check(await transfer(target,null,key,aad,false)===expected,'WAL_CONFLICT')
    }
    await sync(vault)
    return expected
  }finally{await rm(tmp,{force:true})}
}
async function get(key,vault,name,target){
  const tmp=target+'.'+randomUUID()
  try{
    await transfer(join(vault,name),tmp,key,'physical/'+name,false)
    await rename(tmp,target)
  }finally{await rm(tmp,{force:true})}
}
export async function walCommand(root,action,name,path){
  labOnly(root)
  check(segment.test(name))
  const archive=action==='archive'
  check(archive?path==='pg_wal/'+name:action==='fetch'&&path==='pg_wal/RECOVERYXLOG')
  check(await realpath('.')===await realpath(join(root,archive?'source':'target')))
  return context(root,(key,vault)=>archive?put(key,vault,name,path):get(key,vault,name,path))
}

export const sealBase=root=>context(root,(key,vault)=>put(key,vault,'base',join(root,'base.tar')))

// Use the same business lock as command execution. Capture the named point while mutations wait.
export async function markCut(root,pool,reconcile){
  labOnly(root)
  const db=await pool.connect(),name='hc_'+randomUUID().replaceAll('-','')
  let cut
  try{
    await assertDatabase(db,'test')
    const {rows:[{path}]}=await db.query("SELECT current_setting('data_directory') path")
    check(await realpath(path)===await realpath(join(root,'source')),'WAL_LAB_ONLY')
    await db.query('BEGIN')
    await db.query('LOCK TABLE businesses IN EXCLUSIVE MODE')
    const {rows:actors}=await db.query("SELECT id,recovery_generation FROM businesses WHERE recovery_state='ready'")
    check(actors.length===1)
    const report=await reconcile(db,join(root,'media'))
    const {rows:images}=await db.query('SELECT DISTINCT business_id,sha256 FROM document_images')
    const {rows:[mark]}=await db.query('SELECT pg_create_restore_point($1) AS lsn,clock_timestamp() AS created',[name])
    const {rows:[info]}=await db.query('SELECT pg_walfile_name($1) AS last,system_identifier::text AS cluster FROM pg_control_system()',[mark.lsn])
    cut={name,...mark,...info,...actors[0],report,images}
    await db.query('COMMIT')
    await db.query('SELECT pg_switch_wal()')
  }catch(e){await db.query('ROLLBACK');throw e}finally{db.release()}
  return context(root,async(key,vault)=>{
    for(const {business_id,sha256} of cut.images){
      check(uuid(business_id)===cut.id&&hash.test(sha256))
      check(await put(key,vault,sha256,join(root,'media',business_id,sha256))===sha256)
    }
    const label=await readFile(join(root,'base','backup_label'),'utf8')
    const first=label.match(/START WAL LOCATION: .*?\(file ([A-F0-9]{24})\)/)?.[1]
    // The rehearsal initializes a fresh 16 MiB cluster and stays inside its first 4 GiB.
    check(first&&first.slice(0,16)===cut.last.slice(0,16)&&first<=cut.last,'WAL_RANGE_UNSUPPORTED')
    const deadline=Date.now()+60000
    cut.segments=[]
    for(let n=parseInt(first.slice(16),16);n<=parseInt(cut.last.slice(16),16);n++){
      const file=first.slice(0,16)+n.toString(16).toUpperCase().padStart(8,'0')
      while(!await lstat(join(vault,file)).catch(()=>null)){
        check(Date.now()<deadline,'WAL_ARCHIVE_TIMEOUT')
        await wait(100)
      }
      await transfer(join(vault,file),null,key,'physical/'+file,false)
      cut.segments.push(file)
    }
    cut.base=await transfer(join(vault,'base'),null,key,'physical/base',false)
    const path=join(root,name)
    await writeFile(path,JSON.stringify(cut),{flag:'wx',mode:0o600})
    return {name,lsn:cut.lsn,created:cut.created,expectedDigest:await put(key,vault,name,path)}
  })
}

export async function recoverFiles(root,{name,expectedDigest}){
  check(/^hc_[a-f0-9]{32}$/.test(name)&&hash.test(expectedDigest))
  return context(root,async(key,vault)=>{
    const path=join(root,'point.json')
    await get(key,vault,name,path)
    check(await checksum(path)===expectedDigest,'WAL_POINT_MISMATCH')
    const cut=JSON.parse(await readFile(path))
    check(cut.name===name&&cut.segments.at(-1)===cut.last)
    for(const file of cut.segments){
      check(segment.test(file))
      await transfer(join(vault,file),null,key,'physical/'+file,false)
    }
    const base=join(root,'recovered.tar')
    await get(key,vault,'base',base)
    check(await checksum(base)===cut.base)
    for(const {business_id,sha256} of cut.images){
      check(uuid(business_id)===cut.id&&hash.test(sha256))
      const dir=join(root,'recovered-media',business_id)
      await mkdir(dir,{recursive:true,mode:0o700})
      await get(key,vault,sha256,join(dir,sha256))
      check(await checksum(join(dir,sha256))===sha256)
    }
    return cut
  })
}

export async function reviewPhysical(root,pool,cut,reconcile){
  labOnly(root)
  await assertDatabase(pool,'test')
  const {rows:[s]}=await pool.query("SELECT current_setting('data_directory') path,system_identifier::text AS cluster,NOT pg_is_in_recovery() AND pg_last_wal_replay_lsn()=$1 AS reached FROM pg_control_system()",[cut.lsn])
  check(await realpath(s.path)===await realpath(join(root,'target'))&&s.cluster===cut.cluster&&s.reached,'WAL_TARGET_MISMATCH')
  const {rows:businesses}=await pool.query('SELECT id,recovery_generation,recovery_state FROM businesses')
  check(businesses.length===1&&businesses[0].id===cut.id&&businesses[0].recovery_state==='ready'&&
    businesses[0].recovery_generation===cut.recovery_generation,'WAL_GENERATION_MISMATCH')
  const generations=await beginRecovery(pool,'test','Ensayo WAL '+cut.name)
  await pool.query('UPDATE hc_devices SET revoked_at=now() WHERE revoked_at IS NULL')
  await pool.query('UPDATE hc_drafts SET expires_at=least(expires_at,now()) WHERE used_at IS NULL')
  const db=await pool.connect()
  try{
    const report=await reconcile(db,join(root,'recovered-media'))
    check(canonical(report)===canonical(cut.report)&&uuid(generations[cut.id])!==cut.recovery_generation,'WAL_REVIEW_FAILED')
    return report
  }finally{db.release()}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{await walCommand(...process.argv.slice(2))}
  catch(e){if(e.code!=='ENOENT')console.error('WAL_COMMAND_FAILED');process.exitCode=1}
}
