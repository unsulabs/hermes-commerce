// Opt-in local maintenance. No cron installation or external destinations.
import {createHash,randomUUID} from 'node:crypto'
import {lstat,readFile,rename,statfs,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {databasePool} from './database.js'
import {validateVault,sealCommerce} from './commerce-vault.js'

const file='automatic.json'
const digest=value=>createHash('sha256').update(value).digest('hex')
const check=(ok,message)=>{if(!ok)throw Error(message)}
const stamp=ms=>new Date(ms).toISOString()
const failures=new Set(['SECOND_VOLUME_REQUIRED','PRIVATE_PATH_REQUIRED','SEPARATE_PATHS_REQUIRED',
  'SEPARATE_KEY_REQUIRED','INVALID_RECOVERY_KEY','INSUFFICIENT_SPACE','VAULT_VERIFICATION_FAILED',
  'IMAGE_CHECKSUM_FAILED','BACKUP_FILE_MISMATCH','INSTANCE_OR_STATE_MISMATCH','pg_dump_FAILED',
  'DESTINATION_CHANGED','ENOENT','ENOSPC','EACCES','EROFS'])

async function read(directory){
  try{
    const path=join(directory,file),s=await lstat(path)
    check(s.isFile()&&s.uid===process.getuid()&&!(s.mode&0o077),'PRIVATE_PATH_REQUIRED')
    return JSON.parse(await readFile(path))
  }catch(e){if(e.code==='ENOENT')return null;throw e}
}
async function save(directory,state){
  const temp=join(directory,'.auto-'+randomUUID())
  await writeFile(temp,JSON.stringify(state),{mode:0o600,flag:'wx'})
  await rename(temp,join(directory,file))
}
async function destination(options){
  const {vault,keyFile,directory}=options
  await validateVault(options)
  const disk=await lstat(vault)
  for(const path of [vault,directory]){
    const fs=await statfs(path)
    check(fs.bavail*fs.bsize>=256*1024*1024,'INSUFFICIENT_SPACE')
  }
  const key=await readFile(keyFile)
  try{return digest(JSON.stringify([vault,disk.dev,disk.ino,digest(key)]))}
  finally{key.fill(0)}
}

export async function scheduleStatus(directory,actor){
  const s=await read(directory)
  if(!s||actor?.role!=='admin'||actor.businessId!==s.businessId||actor.generation!==s.generation)return null
  const point=s.point?.secondVolume?s.point.created:null
  const age=point?Date.now()-Date.parse(point):NaN
  const ageMinutes=Number.isFinite(age)&&age>=0?Math.floor(age/60000):null
  return {lastVerifiedCut:point,ageMinutes,verifiedAt:point?s.point.verifiedAt:null,
    nextAttemptAt:s.nextAttemptAt,failures:s.failures,lastError:s.lastError,
    atRisk:ageMinutes===null||ageMinutes>=15||s.failures>0||Date.parse(s.nextAttemptAt)<Date.now()}
}

export async function scheduledCut(options,identify,snapshot){
  const {url,directory,instance,automation}=options
  const {enabled,intervalMinutes,retrySeconds}=automation??{}
  check(enabled===true&&Number.isInteger(intervalMinutes)&&intervalMinutes>=1&&intervalMinutes<=1440&&
    Number.isInteger(retrySeconds)&&retrySeconds>=10&&retrySeconds<=300,'INVALID_AUTOMATION')
  const interval=intervalMinutes*60000
  const pool=databasePool(url,1)
  let db
  try{
    db=await pool.connect()
    // A session lock survives the dump's separate transaction and releases on process exit.
    if(!(await db.query("SELECT pg_try_advisory_lock(hashtextextended('hc.backup.v1',0)) AS ok")).rows[0].ok)
      return {status:'busy',waitSeconds:retrySeconds}
    const {businessId,generation}=await identify(db,instance,'ready')
    const old=await read(directory)
    const settings=digest(JSON.stringify([instance,intervalMinutes,retrySeconds,options.vault,options.keyFile]))
    const current=old?.generation===generation&&old.businessId===businessId&&old.settings===settings
    const now=Date.now()
    if(current&&Date.parse(old.lastAttemptAt)<=now&&Date.parse(old.nextAttemptAt)>now)
      return {status:'waiting',failures:old.failures,error:old.lastError,point:old.point,
        nextAttemptAt:old.nextAttemptAt,waitSeconds:Math.ceil((Date.parse(old.nextAttemptAt)-now)/1000)}
    const state={businessId,generation,settings,lastAttemptAt:stamp(now),failures:0,lastError:null,
      point:current?old.point:null}
    try{
      const target=await destination(options)
      const {id,expectedDigest,created,adminId}=await snapshot(options)
      const evidence=await readFile(join(directory,id,'commerce.json'))
      check(digest(evidence)===expectedDigest&&JSON.parse(evidence).generation===generation,'INSTANCE_OR_STATE_MISMATCH')
      check(await destination(options)===target,'DESTINATION_CHANGED')
      const sealed=await sealCommerce({...options,id,expectedDigest})
      check(sealed.verified&&await destination(options)===target,'DESTINATION_CHANGED')
      const completed=Date.now()
      const point={id,expectedDigest,created,verifiedAt:stamp(completed),secondVolume:sealed.secondVolume}
      if(options.purpose==='production'){
        check(adminId && sealed.secondVolume,'INSTANCE_OR_STATE_MISMATCH')
        const receipt={...point,instance,businessId,adminId}
        const path=options.keyFile+'.'+id+'.json'
        await writeFile(path,JSON.stringify(receipt),{mode:0o600,flag:'wx'})
      }
      state.point=point
      state.nextAttemptAt=stamp(Math.max(now+interval,completed+1000))
    }catch(e){
      state.failures=(current?old.failures:0)+1
      state.lastError=[e.message,e.code].find(x=>failures.has(x))??'BACKUP_FAILED'
      state.nextAttemptAt=stamp(Date.now()+Math.min(interval,300000,retrySeconds*1000*2**Math.min(state.failures-1,5)))
    }
    await save(directory,state)
    return {status:state.failures?'failed':'verified',point:state.point,failures:state.failures,
      error:state.lastError,nextAttemptAt:state.nextAttemptAt,waitSeconds:Math.max(1,Math.ceil((Date.parse(state.nextAttemptAt)-Date.now())/1000))}
  }finally{db?.release(true);await pool.end()}
}

// Sleep in short intervals so a change to the active database or an opt-out is observed.
export async function watchCuts(tick){
  const controller=new AbortController()
  const stop=()=>controller.abort()
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  try{
    while(!controller.signal.aborted){
      let result
      try{result=await tick()}
      catch(e){
        if(e.message==='INVALID_AUTOMATION')throw e
        result={status:'failed',error:'SCHEDULER_UNAVAILABLE',waitSeconds:30}
      }
      if(result.status!=='waiting')console.log(JSON.stringify(result))
      await sleep(Math.min(30,result.waitSeconds)*1000,null,{signal:controller.signal})
        .catch(e=>{if(e.name!=='AbortError')throw e})
    }
  }finally{process.off('SIGINT',stop);process.off('SIGTERM',stop)}
}
