import {commerce} from '@carniceria/contracts'
import {canonical,OperationError,setupCommands,uuid} from './operations.js'
import {execFile} from 'node:child_process'
import {access,constants} from 'node:fs/promises'
import {isAbsolute} from 'node:path'
import {recoveryStatus,anonymousStatus,deliveryHealth} from './recovery-status.js'
import {saleOrigins} from './source-policy.js'

const check=(ok,code='INVALID_SETUP',status=400)=>{if(!ok)throw new OperationError(code,status)}
const plain=x=>x!=null&&typeof x==='object'&&!Array.isArray(x)
const string=(x,n)=>typeof x==='string'&&x.length<=n&&!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(x)
const bool=x=>typeof x==='boolean'
const oneOf=(...opts)=>x=>opts.includes(x)
const unique=(values,max)=>Array.isArray(values)&&values.length<=max&&new Set(values).size===values.length
const tone=oneOf('breve','detallado')
export const validSectorLabel=x=>typeof x==='string'&&x.length<=80&&!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(x)
export const cleanSectorLabel=x=>x.trim().replace(/\s+/g,' ')
const answerFields={
  name:x=>string(x,120),sector:x=>typeof x==='string'&&Object.hasOwn(commerce.templates,x),
  sectorLabel:validSectorLabel,historical:bool,
  example:x=>string(x,250),template:bool,policy:oneOf('shared','prepared','independent'),
  units:oneOf('kg','piece','mixed'),alerts:bool,tone,
  payments:x=>unique(x,3)&&x.every(oneOf('cash','card','transfer')),practice:bool
}
const personalFields={
  tone,alerts:bool,language:oneOf('es','en'),agentName:x=>string(x,60)&&x.trim(),
  voice:bool,density:oneOf('normal','compact'),initialView:oneOf('sale','products','cash','query'),
  favorites:x=>unique(x,50)&&x.every(v=>typeof v==='string'&&uuid(v)===v)
}
function validate(fields,values){
  check(plain(values)&&Object.entries(values).every(([k,v])=>Object.hasOwn(fields,k)&&fields[k](v)))
  return values
}
function stepDefaults(profile){
  const {name,sector,alerts,tone}=profile
  return {name,sector,sectorLabel:profile.sectorLabel??'',historical:profile.historical===true,tone,alerts,example:'',template:true,policy:'independent',units:'mixed',
    payments:['cash','card','transfer'],practice:false}
}
const sections=[
  ['name','sector','sectorLabel','example','template','policy','historical'],['units'],['tone','alerts','payments'],['practice']
]
async function preferenceState(db,a,profile){
  const {rows:[last]}=await db.query(`SELECT settings,version FROM hc_preferences
    WHERE business_id=$1 AND user_id=$2 ORDER BY version DESC LIMIT 1`,[a.businessId,a.userId])
  return {tone:profile.tone,alerts:profile.alerts,language:'en',agentName:'Hermes',voice:false,
    density:'normal',favorites:[],initialView:'sale',...last?.settings,version:last?.version??1}
}
async function setupState(db,a,profile){
  const {rows:[last]}=await db.query(`SELECT checkpoint FROM hc_onboarding
    WHERE business_id=$1 ORDER BY version DESC LIMIT 1`,[a.businessId])
  const state=last?.checkpoint??{
    step:0,selection:'',answers:stepDefaults(profile),complete:profile.onboarded,version:1,
    templateVersion:commerce.templates[profile.sector].version,
    steps:sections.map((_,step)=>({step,version:1,status:'pending',source:null,actor:null,updatedAt:null}))
  }
  // Answers belong to the business. A cursor follows the person, independent of their device.
  const {rows:[cursor]}=await db.query(`SELECT checkpoint->'step' AS step,checkpoint->>'selection' AS selection
    FROM hc_onboarding WHERE business_id=$1 AND actor_id=$2 ORDER BY version DESC LIMIT 1`,[a.businessId,a.userId])
  return {...state,answers:{sectorLabel:'',...state.answers,historical:profile.historical===true},step:cursor?.step??0,selection:cursor?.selection??''}
}
export async function setupFor(db,a,profile){
  return {preferences:await preferenceState(db,a,profile),
    onboarding:a.role==='admin'?await setupState(db,a,profile):null}
}
async function currentProfile(db,a){
  const {rows:[info]}=await db.query('SELECT profile,revision FROM hc_profiles WHERE business_id=$1',[a.businessId])
  return info
}
async function validProducts(db,a,ids){
  if(!ids.length)return
  const {rowCount}=await db.query('SELECT id FROM products WHERE business_id=$1 AND id=ANY($2::uuid[]) AND (active OR $3=\'admin\')',
    [a.businessId,ids,a.role])
  check(rowCount===ids.length,'PRODUCT_NOT_FOUND',409)
}

// Recheck at confirmation. The displayed catalog may be stale, or a different
// sector may resolve a cut to a different physical origin than the current one.
export async function requireSellableProduct(db,business,sector,units='mixed'){
  if(units!=='kg'){
    const piece=await db.query(`SELECT 1 FROM products p JOIN piece_stock_detail l
      ON (p.business_id,p.id)=(l.business_id,l.product_id)
      WHERE p.business_id=$1 AND p.active AND p.sale_unit='piece' AND p.price_cents_per_piece>0
        AND l.pieces>0 AND l.condition<>'unknown' LIMIT 1`,[business])
    if(piece.rowCount)return
  }
  if(units!=='piece'){
    const {rows}=await db.query(`SELECT p.name,p.binding_version,g.name AS family,
      ARRAY(SELECT source_id FROM product_source_bindings WHERE business_id=p.business_id AND product_id=p.id) AS links
      FROM products p JOIN catalog_groups g ON (p.business_id,p.group_id)=(g.business_id,g.id)
      WHERE p.business_id=$1 AND p.active AND p.sale_unit='kg' AND p.price_cents_per_kg>0`,[business])
    if(rows.length){
      const resolve=await saleOrigins(db,business,sector)
      if(rows.some(p=>Number(resolve(p.name,p.family,p.links,p.binding_version)?.verified)>0))return
    }
  }
  throw new OperationError('NO_SELLABLE_PRODUCT',409)
}
async function affected(db,a,fields,units){
  if(!fields.some(k=>['sector','template','policy','units'].includes(k)))return []
  const all=fields.some(k=>['template','sector'].includes(k))
  return (await db.query(`SELECT id,name FROM products WHERE business_id=$1 AND active AND
    ($2 OR ($3 AND sale_unit='kg') OR ($4 AND sale_unit<>$5)) ORDER BY name,id`,
    [a.businessId,all,fields.includes('policy'),fields.includes('units'),units])).rows
}

export const onboardingHandlers={
  'preferences.save':{
    roles:['admin','cashier'],
    normalize(p){
      validate(personalFields,p)
      check(Object.keys(p).length>0)
      return p
    },
    async apply(db,a,c){
      const {profile}=await currentProfile(db,a)
      const {version,...settings}=await preferenceState(db,a,profile)
      check(c.expectedVersions.preferences===version,'STALE',409)
      if(c.payload.favorites)await validProducts(db,a,c.payload.favorites)
      await db.query(`INSERT INTO hc_preferences(business_id,user_id,version,operation_id,settings)
        VALUES($1,$2,$3,$4,$5)`,[a.businessId,a.userId,version+1,c.operationId,{...settings,...c.payload}])
      // Receipts can be read by an administrator. Keep private settings out of them.
      return {result:{version:version+1},audit:{version:version+1,fields:Object.keys(c.payload)}}
    }
  },
  'onboarding.save':{
    roles:['admin'],
    normalize(p){
      check(plain(p)&&Object.keys(p).every(oneOf('step','answers','selection','status','source','complete')))
      validate(answerFields,p.answers)
      check(oneOf(0,1,2,3)(p.step)&&bool(p.complete))
      const status=p.status===undefined?(p.complete?'confirmed':'pending'):p.status
      const source=p.source===undefined?'desktop':p.source
      check(oneOf('desktop','mobile','chat','template')(source)&&oneOf('suggested','pending','confirmed','discarded')(status))
      check(!p.complete||(p.step===3&&status==='confirmed'&&source!=='template'))
      if(p.selection!==undefined&&p.selection!=='')check(typeof p.selection==='string'&&uuid(p.selection)===p.selection)
      return {...p,status,source,answers:status==='discarded'?{}:p.answers}
    },
    async apply(db,a,c){
      const {profile,revision}=await currentProfile(db,a)
      const current=await setupState(db,a,profile)
      check(c.expectedVersions.onboarding===current.version&&c.expectedVersions.profile===revision,'STALE',409)
      const {step,complete,source,status,selection=current.selection}=c.payload
      await validProducts(db,a,selection?[selection]:[])
      const answers={...current.answers,...c.payload.answers}
      answers.name=answers.name.trim()
      answers.sectorLabel=answers.sector==='tienda'?cleanSectorLabel(answers.sectorLabel):''
      if(status==='discarded'){
        const defaults=stepDefaults(profile)
        for(const field of sections[step])answers[field]=defaults[field]
      }
      check(!complete||(answers.name&&answers.payments.length),'INCOMPLETE_SETUP',409)
      check(!profile.historical||answers.historical,'HISTORICAL_LOCKED',409)
      const activating=answers.historical&&!profile.historical
      if(activating){
        check(source==='desktop'&&['pending','confirmed'].includes(status)&&!complete,'HISTORICAL_LOCKED',409)
        // The command store holds the business write lock. Check both receipts
        // and imported rows, as a restored store may predate this command log.
        const prior=await db.query(`SELECT 1 WHERE
          EXISTS(SELECT FROM operations WHERE business_id=$1 AND NOT (command_type=ANY($2::text[])))
          OR EXISTS(SELECT FROM inventory_openings WHERE business_id=$1)
          OR EXISTS(SELECT FROM lots WHERE business_id=$1)
          OR EXISTS(SELECT FROM piece_lots WHERE business_id=$1)
          OR EXISTS(SELECT FROM register_days WHERE business_id=$1)
          OR EXISTS(SELECT FROM documents WHERE business_id=$1)`,[a.businessId,setupCommands])
        check(!profile.onboarded&&!prior.rowCount,'HISTORICAL_REQUIRES_EMPTY_STORE',409)
      }
      if(complete){
        if(answers.historical){
          const opening=await db.query(`SELECT 1 WHERE EXISTS(SELECT FROM inventory_openings WHERE business_id=$1)
            OR EXISTS(SELECT FROM operations WHERE business_id=$1 AND command_type='piece.opening')`,[a.businessId])
          check(opening.rowCount,'NO_HISTORICAL_STOCK',409)
        }else await requireSellableProduct(db,a.businessId,answers.sector,answers.units)
      }
      const changed=Object.keys(answerFields).filter(k=>canonical(current.answers[k])!==canonical(answers[k]))
      const changes=changed.map(field=>({field,before:current.answers[field],after:answers[field]}))
      const affectedProducts=await affected(db,a,changed,answers.units)
      const dependencies=new Set()
      if(changed.some(k=>['sector','template','policy'].includes(k)))dependencies.add(1)
      if(changed.some(k=>['sector','template','policy','units','payments'].includes(k)))dependencies.add(3)
      const invalidated=[...dependencies].filter(i=>current.steps[i].status==='confirmed')
      const now=(await db.query('SELECT clock_timestamp() AS stamp')).rows[0].stamp.toISOString()
      const steps=current.steps.map(prior=>{
        const index=prior.step
        const edited=sections[index].some(k=>changed.includes(k))
        if(index!==step&&!edited&&!invalidated.includes(index)&&(!complete||prior.status==='confirmed'))return prior
        return {step:index,version:prior.version+1,actor:a.userId,updatedAt:now,source,
          status:complete?'confirmed':index===step?status:invalidated.includes(index)?'pending':status==='suggested'?'suggested':'pending'}
      })
      const version=current.version+1
      const checkpoint={step,steps,answers,complete,version,selection,
        templateVersion:answers.template?commerce.templates[answers.sector].version:null}
      await db.query(`INSERT INTO hc_onboarding(business_id,version,actor_id,operation_id,source,checkpoint)
        VALUES($1,$2,$3,$4,$5,$6)`,[a.businessId,version,a.userId,c.operationId,source,checkpoint])
      if(complete||activating){
        const {name,sector,sectorLabel,tone,alerts}=answers
        const next=complete?{name,sector,...(sectorLabel?{sectorLabel}:{}),tone,alerts,onboarded:true}:profile
        await db.query(`UPDATE hc_profiles SET profile=$2,revision=revision+1 WHERE business_id=$1`,
          [a.businessId,answers.historical?{...next,historical:true}:next])
      }
      const result={version,revision:revision+Number(complete||activating),step,complete,changes,invalidated,affectedProducts}
      return {result,audit:{version,step,complete,source,status,changed,invalidated}}
    }
  }
}

function readerAvailable(){
  return new Promise(resolve=>execFile('tesseract',['--list-langs'],
    {timeout:2500,maxBuffer:8192,env:{PATH:process.env.PATH}},
    (err,text)=>resolve(!err&&/^eng\s*$/m.test(text))))
}
export async function localHealth(root,directory,actor,reader=readerAvailable()){
  const media=!!(root&&isAbsolute(root))&&await access(root,constants.W_OK|constants.R_OK).then(()=>true,()=>false)
  return {reader:await reader,media,...await recoveryStatus(directory,root,actor)}
}
export function setupRoutes(api,secured,purpose,root){
  let probe,until=0
  api.get('/query/onboarding',({actor:a,query})=>secured(a,async db=>{
    const {profile,revision}=await currentProfile(db,a)
    const setup=await setupFor(db,a,profile)
    const before=Number(query.before??2147483647)
    check(Number.isSafeInteger(before)&&before>0&&before<=2147483647)
    const history=a.role==='admin'?(await db.query(`SELECT version,actor_id AS actor,source,recorded_at AS "updatedAt",checkpoint
      FROM hc_onboarding WHERE business_id=$1 AND version<$2 ORDER BY version DESC LIMIT 21`,[a.businessId,before])).rows:[]
    return {...setup,revision,history:history.slice(0,20),next:history.length>20?history[19].version:null}
  }))
  api.get('/query/support',async({actor:a})=>{
    check(a.role==='admin','FORBIDDEN',403)
    const delivery=await secured(a,db=>deliveryHealth(db,a))
    return anonymousStatus({api:true,database:'ready',...delivery,
      ...await localHealth(root,process.env.PRIVATE_BACKUP_ROOT,a)})
  })
  return async actor=>{
    if(Date.now()>until){probe=readerAvailable();until=Date.now()+60000}
    return {purpose,...await localHealth(root,process.env.PRIVATE_BACKUP_ROOT,actor,probe)}
  }
}
