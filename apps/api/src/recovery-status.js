import {createHash,randomUUID} from 'node:crypto'
import {readFile,writeFile,rename,statfs,stat} from 'node:fs/promises'
import {isAbsolute,join} from 'node:path'
import {uuid} from './operations.js'

const digest=bytes=>createHash('sha256').update(bytes).digest('hex')

// Mirrors the destination, visibility and acknowledgement rules of /inbox/claim.
// Never include tokens, event payloads, counts or timestamps in the support document.
export async function deliveryHealth(db,{businessId,generation}){
  const {rows:[summary]}=await db.query(`
    WITH active AS (
      SELECT d.token_hash,d.user_id,m.role FROM hc_devices d
        JOIN memberships m USING(business_id,user_id) JOIN users u ON u.id=m.user_id
        WHERE d.business_id=$1 AND d.generation=$2 AND d.revoked_at IS NULL AND m.active AND u.active
    ), pending AS NOT MATERIALIZED (
      SELECT o.recorded_at,d.attempt,d.retry_at FROM hc_events e
        JOIN operations o USING(business_id,operation_id)
        JOIN active a ON a.role='admin' OR a.user_id=e.actor_id
        LEFT JOIN hc_delivery d ON d.cursor=e.cursor AND d.token_hash=a.token_hash
        WHERE e.business_id=$1 AND e.generation=$2 AND d.acknowledged_at IS NULL
    ) SELECT profile->>'alerts'='true' AS enabled,
      EXISTS(SELECT FROM pending WHERE recorded_at<=now()-interval '5 minutes') AS delayed,
      EXISTS(SELECT FROM pending WHERE attempt>=5 AND retry_at<=now()) AS exhausted
    FROM hc_profiles WHERE business_id=$1`,[businessId,generation])
  if(!summary)return null
  return summary.enabled?{delivery:summary.delayed?'delayed':'ok',sync:summary.exhausted?'failed':'ok'}
    :{delivery:'disabled',sync:'disabled'}
}

// Construct a new allowlisted object. Diagnostic inputs can contain private identifiers.
export function anonymousStatus(input){
  const local=input.backupStatus
  const checks={
    api:input.api?'ok':'down',
    database:input.database==='ready'?'ok':input.database==='review_required'?'review':'down',
    reader:input.reader?'ok':'down',
    media:input.media?'ok':'unavailable',
    disk:!Number.isFinite(input.freeBytes)?'unknown':input.freeBytes<2**30?'low':'ok',
    backup:!input.database?'unknown':!local?'missing':input.backup?'recent':'stale',
    secondVolume:input.automatic?.atRisk?'at_risk':
      input.automatic?.lastVerifiedCut||(input.backup&&local?.secondVolume)?'verified':'unverified',
    delivery:['ok','disabled','delayed'].includes(input.delivery)?input.delivery:'unknown',
    sync:['ok','disabled','failed'].includes(input.sync)?input.sync:'unknown'
  }
  const codes={api:{down:'API_DOWN'},database:{down:'DATABASE_DOWN',review:'REVIEW_REQUIRED'},
    reader:{down:'READER_DOWN'},media:{unavailable:'MEDIA_UNAVAILABLE'},
    disk:{unknown:'DISK_UNKNOWN',low:'DISK_LOW'},
    backup:{unknown:'BACKUP_UNKNOWN',missing:'BACKUP_MISSING',stale:'BACKUP_STALE'},
    secondVolume:{at_risk:'SECOND_VOLUME_AT_RISK',unverified:'SECOND_VOLUME_UNVERIFIED'},
    delivery:{delayed:'QUEUE_DELAYED',unknown:'QUEUE_UNKNOWN'},sync:{failed:'SYNC_FAILED'}}
  const alerts=Object.entries(checks).map(([key,value])=>codes[key][value]).filter(Boolean)
  return {format:1,checks,alerts}
}

export async function recordCut(directory,{id,expectedDigest},secondVolume){
  const temp=join(directory,'.status-'+randomUUID())
  const path=join(directory,'latest.json')
  if(secondVolume){
    const last=JSON.parse(await readFile(path))
    if(last.id!==id)return
  }
  await writeFile(temp,JSON.stringify({id,expectedDigest,secondVolume}),{flag:'wx',mode:0o600})
  await rename(temp,path)
}

export async function recoveryStatus(directory,media,actor){
  const status={backup:false,backupStatus:null,freeBytes:null}
  if(media&&isAbsolute(media)){
    const fs=await statfs(media).catch(()=>null)
    if(fs)status.freeBytes=fs.bsize*fs.bavail
  }
  if(!directory||!isAbsolute(directory)||actor?.role!=='admin')return status
  try{
    const {scheduleStatus}=await import('./commerce-schedule.js')
    const automatic=await scheduleStatus(directory,actor)
    if(automatic)status.automatic=automatic
  }catch{ /* An unreadable schedule cannot certify a recovery point. */ }
  try{
    const latest=JSON.parse(await readFile(join(directory,'latest.json')))
    const folder=join(directory,uuid(latest.id))
    const data=await readFile(join(folder,'commerce.json'))
    if(digest(data)!==latest.expectedDigest)return status
    const cut=JSON.parse(data)
    if(actor.businessId!==cut.businessId||actor.generation!==cut.generation||
      cut.id!==latest.id||digest(await readFile(join(folder,'manifest.json')))!==cut.manifest||
      !(await stat(join(folder,'business.dump'))).size)return status
    const ageMinutes=Math.floor((Date.now()-Date.parse(cut.created))/60000)
    if(!Number.isFinite(ageMinutes)||ageMinutes<0)return status
    status.backupStatus={created:cut.created,ageMinutes,secondVolume:latest.secondVolume===true}
    status.backup=ageMinutes<15
  }catch{ /* Missing copies and inaccessible private media require attention. */ }
  return status
}
