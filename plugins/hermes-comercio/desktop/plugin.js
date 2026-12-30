// Hermes Desktop loads this file directly. Only the host's SDK and React singleton are imported.
import {createElement as h, useEffect, useRef, useState} from 'react'
import {
  host, atom, useValue, randomUuid, gatewayActivationEpoch, useGatewayActivationEpoch,
  COMPOSER_AREAS, PALETTE_AREA, ROUTES_AREA, SIDEBAR_NAV_AREA, TRANSCRIPT_DIRECTIVE_AREA
} from '@hermes/plugin-sdk'

const id = 'hermes-comercio'
// The native installer pins the global Desktop contribution to its local agent.
// Isolated Webapp and lab hosts already have their own private gateway.
const nativeProfile = null
const area = '/comercio'
const methods = {cash:'Cash', card:'Card', transfer:'Bank transfer'}
const sectors = {cafe:'Coffee and bulk goods', carniceria:'Butcher shop', tienda:'Retail store'}
const protocol = 1 // packages/contracts/comercio.json
function policyChange(profile,sector) {
  if((profile.sector==='carniceria')===(sector==='carniceria'))return null
  return warn('Changing the business type changes how stock is deducted. '+
    (sector==='carniceria'?'Cutting rules and separate stock balances will apply.':
      'Each bulk product will need an explicit stock source.')+
    ' Review the links in Products before selling.')
}
const conditions = {ambient:'Room temperature', fresh:'Fresh', chilled:'Chilled', frozen:'Frozen'}
const money = new Intl.NumberFormat('en-US', {style:'currency',currency:'MXN',currencyDisplay:'narrowSymbol'})
const pesos = n => n == null ? 'Unverified' : money.format(Number(n)/100)
const labelId = v => String(v).slice(0,8).toUpperCase()
const uuid = v => typeof v === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(v)
const norm = s => s.normalize('NFD').replace(/\p{M}/gu,'').trim().toLowerCase()
const piece = p => p.saleUnit === 'piece'
const qty = (n,p) => n == null ? 'Not counted' : piece(p) ? n+' pcs' : (n/1000).toFixed(3)+' kg'
const asDate = () => new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Mexico_City'}).format(new Date())

// Decimal input never rounds. Return null for missing, invalid, excessive or truncated quantities.
export function units(value, digits=2) {
  const text = String(value ?? '').trim().replace(',','.')
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null
  const [whole, fraction=''] = text.split('.')
  if (fraction.length > digits) return null
  const n = Number(whole+fraction.padEnd(digits,'0'))
  return Number.isSafeInteger(n) && n <= 1e9 ? n : null
}

function eligible(p, state) {
  if (p.sources.length !== 1) return []
  return state.stock.filter(l => l.source === p.sources[0] && l.condition !== 'unknown' &&
    piece(p) === (l.pieces != null))
}
function remaining(p, state) {
  const lots = eligible(p, state)
  return lots.length ? lots.reduce((n,l) => n+Number(l.pieces ?? l.grams),0) : null
}

// Reproduce the server's ordered stock snapshot for review. The transaction revalidates every line.
export function quotation(rows, state) {
  const used = new Map()
  let total = 0
  const lines = rows.map(row => {
    const product = state.products.find(p => p.active && p.id === row.id)
    if (!product) return {error:'Select an active product.'}
    const count = units(row.count, piece(product) ? 0 : 3)
    const price = row.approved ?? product.price
    const source = product.sources[0]
    const stock = remaining(product, state)
    const before = stock == null ? null : stock-(used.get(source) ?? 0)
    const exact = count * price
    const amount = piece(product) ? exact : Math.floor((exact+500)/1000)
    const error = !count ? (piece(product) ? 'Enter a whole number of items.' : 'Enter the weight in kg with up to three decimal places.')
      : !price ? 'Price missing.' : row.printed && row.printed !== price ? 'Price approval required.'
      : before == null ? 'Check the stock level and source.' : count > before ? 'Insufficient stock.'
      : !Number.isSafeInteger(exact) || !amount || amount > 1e9 ? 'Check the amount.' : null
    if (!error) {
      total += amount
      used.set(source, (used.get(source) ?? 0)+count)
    }
    const line = {product:product.id, productVersion:product.version, bindingVersion:product.binding_version,
      price, index:row.index ?? null, ...(piece(product) ? {pieces:count} : {grams:count}), before,
      snapshot:eligible(product,state).map(l => [l.lot,l.location_id,l.version])}
    return {product,line,amount,after:before-count,error}
  })
  return {lines,total,valid:!!lines.length && lines.length<=100 && lines.every(l=>!l.error) && total<=1e9}
}

export function payment(fields,total) {
  const pay = Object.fromEntries(Object.keys(methods).map(m=>[m,fields[m] ? units(fields[m]) : 0]))
  const {cash,card,transfer} = pay
  if (Object.values(pay).includes(null)) return {error:'Use up to two decimal places.'}
  const missing = total-cash-card-transfer
  if (missing) return {error:(missing>0?'Still to allocate ':'Overpaid by ')+pesos(Math.abs(missing))}
  const received = cash ? units(fields.received) : 0
  const netCash = cash && fields.netCash ? units(fields.netCash) : cash
  const netCard = card && fields.netCard ? units(fields.netCard) : card
  if ((cash && !netCash) || (card && !netCard)) return {error:'Check the actual amount.'}
  if (received == null || received < netCash) return {error:'Enter the cash received.'}
  const change = received-netCash
  const roundingConfirmed = netCash !== cash || netCard !== card
  const cashEntry = cash ? {net:netCash,received,delta:netCash-cash,change} : null
  return {change,roundingConfirmed, payload:{...pay,received,netCash,netCard,cashEntry,roundingConfirmed}}
}

const styles = [
  '.hc-market .hc-compact .hc-stack{gap:8px}.hc-market .hc-compact .hc-box{padding:10px;gap:8px}.hc-market .hc-compact .hc-soft{padding:8px}',
  '.hc-market{--hc-line:color-mix(in srgb,currentColor 15%,transparent);--hc-wash:color-mix(in srgb,currentColor 4%,transparent);--hc-accent:light-dark(#146149,#80dcc1);--hc-fg:var(--foreground,#20352e);--hc-bg:var(--background,#fff);--hc-attn:light-dark(#92461b,#ffc98a);color:var(--hc-fg);background:var(--hc-bg);height:100%;width:100%;overflow:auto;container:shop/inline-size;font:inherit;font-size:14px;line-height:1.45;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}',
  '.hc-market *{box-sizing:border-box;min-width:0}.hc-market article{max-width:780px;margin:auto;padding:22px 20px 40px;display:grid;gap:18px}',
  '.hc-market :is(h1,h2,h3,p,form){margin:0}.hc-market h1{font-size:24px;line-height:1.18;letter-spacing:-.035em;font-weight:650}.hc-market h2{font-size:18px;letter-spacing:-.02em;font-weight:650}.hc-market h3{font-weight:650;font-size:15px}',
  '.hc-market small{display:block;font-size:12px;opacity:.79}.hc-market em{font-style:normal;color:var(--hc-accent);font-weight:650}.hc-market strong{font-weight:650}.hc-market [role=alert]{color:var(--hc-attn)}',
  '.hc-market .hc-row{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}.hc-market .hc-stack{display:grid;gap:12px;align-content:start}',
  '.hc-market .hc-grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(min(100%,145px),1fr))}.hc-market .hc-wrap{display:flex;gap:6px;align-items:center;flex-wrap:wrap}',
  '.hc-market .hc-box{border:1px solid var(--hc-line);border-radius:14px;padding:16px;display:grid;gap:12px}.hc-market .hc-soft{background:var(--hc-wash);padding:12px;border-radius:10px;display:grid;gap:8px}',
  '.hc-market .hc-rule{height:1px;background:var(--hc-line)}.hc-market .hc-kicker{text-transform:uppercase;letter-spacing:.105em;font-size:11px;font-weight:700;color:var(--hc-accent)}',
  '.hc-market :is(button,input,select){color:inherit;font:inherit;min-height:44px;max-width:100%;padding:9px 12px;border:1px solid var(--hc-line);border-radius:10px;background:var(--hc-bg)}.hc-market :is(input,select){width:100%;display:block;margin-top:5px;font-size:15px}',
  '.hc-market button{cursor:pointer;font-weight:550}.hc-market button:hover:not(:disabled){background:var(--hc-wash);border-color:var(--hc-accent)}.hc-market button:disabled{cursor:default;opacity:.48}',
  '.hc-market button.hc-primary{background:#146149;color:white;border-color:transparent}.hc-market button.hc-primary:hover:not(:disabled){background:#0d4d39}.hc-market button.hc-text{background:transparent;color:var(--hc-accent);border-color:transparent;padding:6px 5px}',
  '.hc-market :is(input,button,select,summary):focus-visible{outline:3px solid var(--hc-accent);outline-offset:2px}.hc-market label{display:block;font-size:13px;font-weight:550}.hc-market input[type=checkbox]{width:18px;height:18px;min-height:0;display:inline;margin:0 8px 0 0;vertical-align:middle;accent-color:#146149}',
  '.hc-market nav{display:flex;border-bottom:1px solid var(--hc-line);gap:12px;flex-wrap:wrap}.hc-market nav button{padding:5px 0;border:0;border-radius:0;font-size:13px}.hc-market nav [aria-current=page]{border-bottom:2px solid var(--hc-accent);color:var(--hc-accent)}',
  '.hc-market summary{cursor:pointer;font-weight:600;line-height:32px}.hc-market details[open] summary{margin-bottom:12px}.hc-market details{border-top:1px solid var(--hc-line);padding-top:10px}',
  '.hc-market .hc-sum{background:var(--hc-bg);border-top:1px dashed var(--hc-line);padding:14px 0}.hc-market .hc-sum strong{font-size:22px;letter-spacing:-.02em}',
  '.hc-market .hc-ticket{border-top:4px solid #26836b}.hc-market .hc-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:currentColor;margin-right:6px}',
  '.hc-market .hc-item{display:flex;width:100%;gap:8px;align-items:center;justify-content:space-between;text-align:left}.hc-market .hc-item>span:last-child{text-align:right}.hc-market .hc-item[aria-pressed=true]{border-color:var(--hc-accent);background:color-mix(in srgb,var(--hc-accent) 8%,transparent)}',
  '.hc-market .hc-meter{display:flex;gap:5px}.hc-market .hc-meter i{height:4px;flex:1;border-radius:2px;background:var(--hc-line)}.hc-market .hc-meter .hc-done{background:var(--hc-accent)}',
  '.hc-market textarea:focus-visible{outline:3px solid var(--hc-accent);outline-offset:2px}.hc-market :is(button,input,select,textarea,summary){scroll-margin-block:12px}',
  '@container shop (max-width:360px){.hc-market article{padding:15px 12px}.hc-market .hc-box{padding:12px}.hc-market nav{gap:9px}}'
].join('\n')

const block = (name,...children) => h('div',{className:'hc-'+name},...children)
const stack = (...items) => block('stack',...items)
const grid = (...items) => block('grid',...items)
// Separate adjacent text nodes so label and amount occupy distinct flex items.
const row = (...items) => block('row',...items.map(item=>
  typeof item==='string'||typeof item==='number'?h('span',null,item):item))
const wrap = (...items) => block('wrap',...items)
const box = (...items) => block('box',...items)
const note = text => h('small',null,text)
const bold = text => h('strong',null,text)
const title = text => h('h2',null,text)
const warn = text => text && h('p',{role:'alert'},text)
const fold = (text,...children) => h('details',null,h('summary',null,text),stack(...children))
const button = (text,onClick,kind='',disabled=false) => h('button',{type:'button',onClick,className:'hc-'+kind,disabled},text)
const primary = (text,onClick,disabled=false) => button(text,onClick,'primary',disabled)
const ask = (ui,name,ref) => button('Ask Hermes',()=>ui.ask(name,ref),'text')
const pick = (label,value,choices,onChange) => h('label',null,label,h('select',{'aria-label':label,value,onChange:e=>onChange(e.target.value)},
  Object.entries(choices).map(([v,text])=>h('option',{value:v,key:v},text))))
const items = (list,empty='Select') => ({'':empty,...Object.fromEntries(list.map(p=>[p.id,p.name]))})
const field = (label,value,onChange,props={}) => h('label',null,label,h('input',{
  value:value??'',maxLength:100,...props,onChange:e=>onChange(e.target.value)}))
const decimal = (label,value,onChange,props) => field(label,value,onChange,{inputMode:'decimal',placeholder:'0.00',...props})
const toggle = (label,value,onChange) => h('label',null,h('input',{type:'checkbox',checked:!!value,onChange:e=>onChange(e.target.checked)}),label)
const stat = (label,value) => block('soft',note(label),bold(value))
function useForm(initial={}) {
  const [data,set] = useState(initial)
  return [data,key=>value=>set(old=>({...old,[key]:value})),set]
}

const setupLabels=['Business','Products','Operations','Practice']
const inventoryPolicies={shared:'Shared stock source',prepared:'Prepared in advance',independent:'Separate stock balances'}
const saleUnits={mixed:'Weight and pieces',kg:'Weight only',piece:'Pieces only'}
const tones={breve:'Brief',detallado:'Detailed'}
const destinations={products:'Products',sale:'Sell',cash:'Register',query:'More'}
const historicalDestinations={products:'Products',query:'More'}
const toggleChoice=(list,item,enabled)=>enabled?[...list,item]:list.filter(x=>x!==item)
const stepsStatus={pending:'In progress',suggested:'Suggested',confirmed:'Confirmed',discarded:'Dismissed'}
const setupSources={desktop:'Desktop',mobile:'Phone',chat:'Chat',template:'Template'}

function Setup({ui}){
  if(!ui.data.preferences||ui.admin&&!ui.data.onboarding)return warn('Update the service to set up this business.')
  if(!ui.admin)return h(Personal,{ui})
  return stack(h(SetupFlow,{ui}),fold('My preferences',h(Personal,{ui})),
    h(SetupHistory,{ui}),h(Diagnostics,{ui}))
}
function Diagnostics({ui}){
  const {diagnostics:d,businessId,userId}=ui.data
  return fold('Connection and recovery',row('Business',labelId(businessId)),row('Manager',labelId(userId)),
    row('Service','Local device · connected'),row('Scanner',d?.reader?'Available':'Enter manually'),
    row('Private images',d?.media?'Available':'Unchecked'),row('Backup',d?.backup?'Verified':'Unverified'),
    d?.backupStatus&&note('Last backup '+d.backupStatus.ageMinutes+' min ago · '+(d.backupStatus.secondVolume?
      'A second copy was verified when written. Make sure the drive is available.':'No record of a backup on another drive.')),
    d?.freeBytes!=null&&row('Space for originals',(d.freeBytes/2**30).toFixed(1)+' GiB'),
    nativeProfile&&ui.admin&&h(NativeCare,{ui}),
    ui.admin&&h(Support,{ui}),
    note('Access is tied to the connected Hermes profile. To switch businesses, use the authorized profile for that business.'),
    note('Before restoring a backup, verify it in an isolated environment and compare balances. Use the separate recovery tool to restore it.'))
}

const careActions={
  snapshot:['Create local backup','This computer will store a copy. Back up to an external drive as well in case you lose this device.'],
  enable:['Enable encrypted backups','This starts a full backup now and every ten minutes while the service is running. Monitor free disk space.'],
  pause:['Pause backups','Any backup in progress can finish. New transactions will have no automatic backup until you resume.'],
  resume:['Resume backups','The service will reuse your backup drive and key folder. Make sure both are available.'],
  'alerts-on':['Enable alerts','The service will check for pending tasks every 15 minutes, even with this panel closed. Alerts stay on this computer.'],
  'alerts-off':['Pause alerts','Automatic checks will stop. You can still review tasks in the panel.']
}
function NativeCare({ui}){
  const [paths,put]=useForm({vault:'',keys:''})
  const [action,choose]=useState('')
  const [result,show]=useState(null)
  const [busy,wait]=useState(false)
  const [error,fail]=useState('')
  const lock=useRef(false)
  const vault=paths.vault.trim(),keys=paths.keys.trim()
  const folder=value=>value.startsWith('/')&&value!=='/'&&!/[\r\n\0]/.test(value)
  const valid=folder(vault)&&folder(keys)&&vault!==keys
  async function run(kind){
    if(!ui.admin||!ui.current()||lock.current||kind==='enable'&&!valid)return
    lock.current=true
    wait(true)
    fail('')
    try{
      const data=kind==='enable'?{vault,keys}:{}
      const r=await ui.ctx.rest('/native-care',{method:'POST',body:{action:kind,data},timeoutMs:180000})
      if(!ui.current())return
      if(typeof r?.message!=='string'||typeof r.ok!=='boolean')throw Error()
      show(r.backups?r:null)
      if(!r.ok)fail(r.message||'Check the drive and folder permissions.')
    }catch{
      if(ui.current()){
        show(null)
        fail('The result could not be confirmed. Check the status before trying again.')
      }
    }finally{
      lock.current=false
      if(ui.current()){wait(false);choose('')}
    }
  }
  const select=kind=>button(careActions[kind][0],()=>{fail('');choose(kind)},'',busy)
  const state={active:'Enabled',paused:'Paused',off:'Not configured'}
  return box(title('Backups and alerts'),
    note('These controls work privately without sending information to the chat.'),
    result&&stack(row('Automatic backups',state[result.backups]||'Unverified'),
      result.backupError&&warn('A backup failed. Check the drive, free space and key folder.'),
      row('Local alerts',result.alerts?'Enabled':'Disabled'),
      result.alertsError&&warn('Could not check alerts. Review the task schedule.')),
    h('div',{role:'status'},busy?'Checking operation…':result?.ok&&!action&&result.message),
    error&&warn(error),
    result?.ok&&result.notice&&!action&&block('soft',bold('Latest alert'),h('p',{style:{whiteSpace:'pre-wrap'}},result.notice)),
    action?stack(bold(careActions[action][0]),note(careActions[action][1]),
      action==='enable'&&stack(
        note('Use an empty private folder on a different drive from the store. In Finder, select the folder and press ⌥⌘C to copy its path.'),
        field('Encrypted backup folder',paths.vault,put('vault'),{placeholder:'Paste the backup drive path',autoComplete:'off',spellCheck:false,disabled:busy,maxLength:1024}),
        note('Store the key and receipts on another volume, outside the installation. Keep a secure duplicate off this computer.'),
        field('Key and receipt folder',paths.keys,put('keys'),{placeholder:'Paste the key folder path',autoComplete:'off',spellCheck:false,disabled:busy,maxLength:1024}),
        !valid&&note('Enter two different full paths starting with /.')),
      wrap(primary('Confirm · '+careActions[action][0],()=>run(action),busy||action==='enable'&&!valid),
        button('Cancel',()=>choose(''),'text',busy))):
    stack(wrap(button('Check status',()=>run('status'),'',busy),select('snapshot')),
      result?.backups==='off'&&select('enable'),
      result?.backups==='active'&&select('pause'),
      result?.backups==='paused'&&select('resume'),
      !result&&note('Check the status to configure automatic backups and alerts.'),
      typeof result?.alerts==='boolean'&&stack(note('Set up the schedule in More → Pending before enabling alerts.'),
        wrap(select(result.alerts?'alerts-off':'alerts-on'),button('Read latest alert',()=>run('alerts-read'),'',busy)))))
}

const checkNames={api:'Service',database:'Database',reader:'Local scanner',media:'Private images',disk:'Free space',
  backup:'Recent backup',secondVolume:'Second drive',delivery:'Alert delivery',sync:'Sync'}
const checkLabels={ok:'Available',down:'Offline',review:'Needs review',unavailable:'Unavailable',unknown:'No data',
  low:'Low disk space',recent:'Up to date',missing:'No backup',stale:'Out of date',verified:'Verified',at_risk:'At risk',
  unverified:'Unverified',disabled:'Disabled',delayed:'Delayed',failed:'Errors'}
const remedies={
  API_DOWN:'Make sure the business service is running.',
  DATABASE_DOWN:'Check the database connection before entering another record.',
  REVIEW_REQUIRED:'Verify the restore before resuming the shift.',
  READER_DOWN:'Enter items manually while the scanner recovers.',
  MEDIA_UNAVAILABLE:'Check the image drive before saving originals.',
  DISK_UNKNOWN:'Check free space on the image drive.',
  DISK_LOW:'Less than 1 GiB remains. Make room for the next images.',
  BACKUP_UNKNOWN:'Check your connection and refresh the backup status.',
  BACKUP_MISSING:'Create and verify a backup of the business.',
  BACKUP_STALE:'Check when the last backup ran.',
  SECOND_VOLUME_AT_RISK:'Reconnect the second drive and verify the backup.',
  SECOND_VOLUME_UNVERIFIED:'Make sure you have another verified backup off this computer.',
  QUEUE_DELAYED:'Review pending alerts and acknowledge the ones you have read.',
  QUEUE_UNKNOWN:'Check alert delivery again.',
  SYNC_FAILED:'Check the linked device\'s connection and review pending tasks again.'
}
function Support({ui}){
  const [report,show]=useState()
  const [busy,wait]=useState(false)
  const copy=useRef(null)
  async function inspect(){
    if(!ui.admin||!ui.current()||busy)return
    wait(true)
    show(undefined)
    try{
      const data=await ui.ctx.rest('/query/support')
      if(data?.format!==1||!Array.isArray(data.alerts)||data.alerts.some(k=>typeof k!=='string'||!Object.hasOwn(remedies,k)))throw Error()
      const checks={}
      for(const key of Object.keys(checkNames)){
        const state=data.checks?.[key]
        if(typeof state!=='string'||!Object.hasOwn(checkLabels,state))throw Error()
        checks[key]=state
      }
      if(ui.current())show({format:1,checks,alerts:data.alerts})
    }catch{if(ui.current())show(null)}finally{wait(false)}
  }
  return box(title('Support diagnostics'),
    note('Check device status. The support summary excludes names, sales, files and credentials. You choose whether to send it.'),
    button(busy?'Checking…':'Check services',inspect,'',busy),
    report===null&&warn('Could not check status. Check your connection and try again.'),
    report&&stack(...Object.entries(report.checks).map(([key,state])=>row(checkNames[key],bold(checkLabels[state]))),
      report.alerts.length?stack(bold('What to check'),...report.alerts.map(k=>note(remedies[k]))):note('No alerts found.'),
      fold('View support summary',h('label',null,'Status without business data',h('textarea',{ref:copy,readOnly:true,rows:7,'aria-label':'Status without business data',
        value:JSON.stringify(report,null,2),spellCheck:false})),
        button('Select text',()=>{copy.current?.focus();copy.current?.select()}))))
}
function HistoricalStock({stock}){
  if(!stock.length)return note('No historical lots yet.')
  const grams=stock.reduce((n,l)=>n+Number(l.grams??0),0)
  const pieces=stock.reduce((n,l)=>n+Number(l.pieces??0),0)
  const unknown=stock.filter(l=>l.condition==='unknown').length
  return box(bold('Historical inventory'),
    grid(stat('Lots',stock.length),stat('Recorded weight',qty(grams,{})),stat('Recorded pieces',pieces)),
    note('Lots with no documented condition · '+unknown),
    note('These figures come from the imported snapshot. Sales and register transactions are disabled.'))
}
function SetupFlow({ui}){
  const {profile,revision,checkout:s,onboarding:o}=ui.data
  const [initial]=useState(()=>({onboarding:o.version,profile:revision}))
  const [form,put,set]=useForm(o.answers)
  const [selection,choose]=useState(o.selection)
  const [step,go]=useState(o.complete?0:o.step)
  const [practice,train]=useState(false)
  const [custom,setCustom]=useState(!!o.answers.sectorLabel)
  const label=form.sectorLabel?.trim()||''
  const incomplete=!form.name.trim()||custom&&!label
  const changed=initial.onboarding!==o.version||initial.profile!==revision
  const historical=!!profile.historical
  const activating=!historical&&!!form.historical
  const inventory=ui.data.inventory
  const counted=!!(inventory?.openings?.length||inventory?.pieceOpenings?.length)
  const chooseMode=!historical&&(activating||!profile.onboarded&&!counted&&!s.stock.length&&!s.day)&&
    block('soft',toggle('Practice with historical inventory',form.historical,put('historical')),
      note('Select this only to review a past snapshot. Leave it unchecked to sell from current stock.'),
      activating&&warn('Confirming reserves this store for practice. You will need a new store for live operations.'))
  const active=s.products.filter(p=>p.active)
  const products=active.filter(p=>form.units==='mixed'||p.saleUnit===form.units)
  const reason=p=>!Number(p.price)?'Add the price':p.sources.length!==1?'Link a stock source':
    remaining(p,s)>0?'':'Confirm the count and condition'
  const missing=products.filter(reason)
  const ready=products.length-missing.length
  const canFinish=historical?counted:ready>0
  const product=products.find(p=>p.id===selection)
  const sample=product||missing[0]||products[0]
  function save(complete,status=complete?'confirmed':'pending',target){
    if(complete&&(!canFinish||incomplete||!form.payments.length))return
    ui.prepare('onboarding.save',{step:activating?1:step,complete,status,source:'desktop',answers:{...form,name:form.name.trim(),sectorLabel:label},
      selection:target||product?.id||''},initial,target)
  }
  function change(key,value){
    if(form[key]===value)return
    if(key==='units')choose('')
    set(old=>({...old,[key]:value,practice:false}))
  }
  if(practice)return h(Practice,{form,products,selection,finish:passed=>{if(passed)put('practice')(true);train(false)}})
  return stack(
    row(block('kicker','Setup · '+(step+1)+' of 4'),note('Revision '+initial.onboarding)),
    block('meter',setupLabels.map((_,i)=>h('i',{key:i,className:i<=step?'hc-done':''}))),
    changed&&box(warn('Settings changed in another session. Your edits are still here.'),
      ...Object.keys(form).filter(k=>JSON.stringify(form[k])!==JSON.stringify(o.answers[k])).map(k=>detail(ui,k,o.answers[k])),
      button('Load changes',ui.reset)),
    step===0&&stack(title('What do you sell each day?'),
      note('Describe it in chat or fill in the form. If you need to stop, save your progress before leaving.'),
      field('Business name',form.name,put('name'),{placeholder:'Name shown on receipts',maxLength:120}),
      chooseMode,
      pick('Business type',custom?'other':form.sector,{...sectors,other:'Other business type'},v=>{
        setCustom(v==='other')
        set(old=>({...old,sector:v==='other'?'tienda':v,sectorLabel:'',practice:false}))
      }),
      custom&&field('Business type name',form.sectorLabel,put('sectorLabel'),{placeholder:'Hardware store, stationery shop, florist…',maxLength:80}),
      policyChange(profile,form.sector),
      field('Example sale · optional',form.example,put('example'),{maxLength:250,placeholder:'What you sell, how much and how customers pay'}),
      toggle('Use suggestions for this business type',form.template,v=>change('template',v)),
      form.template&&block('soft',bold('Sample transaction'),
        form.sector==='cafe'?'Do you grind coffee from the same sack or prepare bags in advance?':
        form.sector==='carniceria'?'Do you stock cuts separately or break down larger cuts to order?':
        'Do you sell each item separately or offer several sizes of the same product?',
        note('Suggestions do not add stock.')),
      pick('How sales affect stock',form.policy,inventoryPolicies,v=>change('policy',v)),
      note(form.policy==='prepared'?'Record inputs and yield in Production first. Sales deduct the prepared product.':
        form.policy==='shared'?'Link different sizes to the same source in Products to share one stock balance.':
        'Confirm the balance for each stock source separately.'),
      button('Describe a sale in chat',()=>ui.ask('business setup','setup · revision '+initial.onboarding),'text'),
      button('Practice with an example',()=>train(true),'',!form.payments.length)),
    step===1&&stack(title('Products and stock'),
      pick('Sales units',form.units,saleUnits,v=>change('units',v)),
      note('Mexican pesos · 1 g precision and whole pieces · Central Mexico time.'),
      chooseMode,
      !activating&&h(CatalogImport,{ui}),
      !activating&&h(StockImport,{ui}),
      historical?h(HistoricalStock,{stock:s.stock}):grid(stat('With price and stock',ready),stat('Needs review',missing.length)),
      active.length>products.length&&note((active.length-products.length)+' items use other units. Select Weight and pieces to include them.'),
      products.length?stack(pick('Try a product',selection,items(products),choose),
        product&&h(StockPreview,{ui,p:product,key:product.id}),
        !historical&&!activating&&missing.length>0&&fold('Tasks by product',...missing.map(p=>row(p.name,
          button(reason(p),()=>save(false,'pending',p.id),'text',changed))))):
        note(active.length?'No products use this unit.':'Import your catalog or open Products to add your first item.'),
      !activating&&note('Opening Products saves your progress. Select an item to edit its price, link stock or enter an opening count.'),
      !activating&&button('Save and open Products',()=>save(false,'pending',''),'',changed),
      note('Opening counts are separate from purchases and debts. Unit settings guide setup and leave all products available.')),
    step===2&&stack(title('How you work'),
      pick('Hermes responses',form.tone,tones,put('tone')),
      toggle('Notify me about pending tasks',form.alerts,put('alerts')),
      form.alerts&&block('soft',bold('Sample alert'),sample?
        sample.name+' · '+(historical?'Historical practice':reason(sample)||'Available')+(form.tone==='breve'?'':' · '+qty(remaining(sample,s),sample)+' · '+pesos(sample.price)):
        'Add a product to '+form.name+' to start tracking inventory.',
        note('Sample preview. No messages will be sent.')),
      bold('Usual payment methods'),...Object.entries(methods).map(([key,name])=>toggle(name,form.payments.includes(key),
        checked=>change('payments',toggleChoice(form.payments,key,checked)))),
      !form.payments.length&&warn('Choose at least one payment method.'),
      note('Administrators verify digital payments. Bank receipts are kept as private evidence.'),
      note('Manage permissions and registers in More. Set personal preferences separately.')),
    step===3&&stack(title('Review your settings'),
      box(row('Business',bold(form.name)),row('Business type',label||sectors[form.sector]),row('Units',saleUnits[form.units]),
        row('Inventory',inventoryPolicies[form.policy]),row('Responses',tones[form.tone]),row('Alerts',form.alerts?'Yes':'No'),
        row('Methods',form.payments.map(m=>methods[m]).join(', ')),policyChange(profile,form.sector),
        !historical&&row('With price and stock',ready),!historical&&row('Needs review',missing.length),row('Practice',form.practice?'Completed':'Optional')),
      historical&&h(HistoricalStock,{stock:s.stock}),
      !canFinish&&warn(historical?'To finish practice setup, import historical stock for at least one source or one product sold by the piece.':
        'To finish setup, enter at least one item with a price, stock source and verified balance.'),
      button('Review products and stock',()=>go(1)),
      !historical&&!ui.data.diagnostics?.backup&&note('Verify the backup before going live.'),
      note('You can set up recipes and alerts later. Saving settings leaves the register closed and excludes practice balances.'),
      button(form.practice?'Repeat practice':'Practice a sale',()=>train(true),'',!form.payments.length),
      button('Edit business',()=>go(0),'text')),
    row(step>0&&button('Back',()=>go(step-1)),
      activating?primary('Enable historical practice',()=>save(false),changed||incomplete):
      step===3?primary(historical?'Review historical practice':'Review settings',()=>save(true),changed||incomplete||!form.payments.length||!canFinish):
        primary('Continue',()=>go(step+1),step===0&&incomplete||step===2&&!form.payments.length)),
    !activating&&button('Save and finish later',()=>save(false),'text',changed),
    !activating&&o.steps[step]?.status==='suggested'&&button('Dismiss suggestion',()=>save(false,'discarded'),'',changed))
}

function ProductEditor({ui,product:p}) {
  const {checkout:s} = ui.data
  const [version] = useState(p?.version)
  const [f,put] = useForm({name:p?.name||'',price:p?.price?(p.price/100).toFixed(2):'',
    group:p?.group_id||'',unit:p?.saleUnit||(ui.data.onboarding?.answers.units==='piece'?'piece':'kg'),aliases:(p?.aliases??[]).join(', ')})
  const value = units(f.price)
  const duplicate=s.products.find(x=>x.id!==p?.id&&norm(x.name)===norm(f.name))
  function submit() {
    ui.prepare(p?'product.update':'product.create',{
      id:p?.id||randomUuid(),name:f.name.trim(),groupId:f.group,active:p?.active??true,
      aliases:f.aliases.split(',').map(x=>x.trim()).filter(Boolean),saleUnit:f.unit,
      priceCentsPerKg:f.unit==='kg'?String(value):null,priceCentsPerPiece:f.unit==='piece'?String(value):null,
      reason:f.reason.trim()
    },p?{product:version}:{})
  }
  return stack(field('Product name',f.name,put('name')),duplicate&&warn('Already exists '+duplicate.name+'. Look up the product before adding another.'),
    pick('Group',f.group,items(s.groups),put('group')),
    grid(p?stat('Unit',piece(p)?'Piece':'Kilogram'):pick('Unit',f.unit,{kg:'Kilogram',piece:'Piece'},put('unit')),
      decimal('Price per '+(f.unit==='piece'?'piece':'kg'),f.price,put('price'))),
    field('Other names, separated by commas',f.aliases,put('aliases')),
    field('Reason',f.reason,put('reason')),
    version!==p?.version && warn('This record changed. Reopen it before saving.'),
    primary('Review product',submit,!!duplicate||!f.name.trim()||!f.group||!value||!f.reason?.trim()||version!==p?.version))
}

function StockEditor({ui,product:p}) {
  const {inventory:inv,checkout:s} = ui.data
  const [f,put] = useForm({source:p.sources[0]||'',date:asDate(),condition:'',location:''})
  const source = inv.sources.find(x=>x.id===p.sources[0])
  const opened = piece(p) ? inv.counted?.some(x=>x.id===p.id && x.opened) || remaining(p,s)!=null : source?.openingDocumented
  const n = units(f.count,piece(p)?0:3)
  const ref = f.ref?.trim()
  function opening(){
    const line = {locationId:f.location,condition:f.condition}
    const base = {reference:ref,reason:'Documented opening count'}
    if (piece(p)) ui.prepare('piece.opening',{...base,date:f.date,productId:p.id,lines:[{...line,pieces:n}]},{product:p.version,profile:ui.data.revision})
    else ui.prepare('inventory.opening',{...base,observedOn:f.date,sourceId:source.id,
      lines:[{...line,id:randomUuid(),reference:ref,grams:String(n)}]},{source:source.version,profile:ui.data.revision})
  }
  return stack(
    !piece(p) && fold('Link stock',
      pick('Product stock source',f.source,items(inv.sources),put('source')),
      note('Products linked to the same source share stock.'),
      field('Reason for linking',f.reason,put('reason')),
      button('Review link',()=>ui.prepare('product.bind-sources',
        {productId:p.id,sourceIds:[f.source],reason:f.reason.trim()},{binding:p.binding_version}),'',
        !f.source||f.source===p.sources[0]||!f.reason?.trim())),
    !opened && (piece(p)||source) && fold('Opening stock',
      note('Enter the physical count without recording a purchase or debt.'),
      grid(field('Date',f.date,put('date'),{type:'date'}),decimal(piece(p)?'Pieces counted':'Kilograms counted',f.count,put('count'))),
      pick('Location',f.location,items(s.locations),put('location')),
      pick('Condition',f.condition,{'':'Select',...conditions},put('condition')),
      field('Count reference',f.ref,put('ref')),
      primary('Review count',opening,!ref||!f.date||!f.location||!f.condition||n===null)))
}

function favoritesFirst(ui){
  const saved=new Set(ui.data.preferences?.favorites||[])
  return ui.data.checkout.products.filter(p=>p.active).sort((a,b)=>Number(saved.has(b.id))-Number(saved.has(a.id)))
}
function ProductList({ui}) {
  const {checkout:s} = ui.data
  const [f,put] = useForm({groupFilter:'',search:'',selected:ui.focusProduct.current})
  useEffect(()=>{ui.focusProduct.current=''},[])
  const resume=ui.admin&&ui.data.onboarding?.complete===false&&button('Resume setup',()=>ui.go('setup'))
  const active = favoritesFirst(ui)
  const historical=!!ui.data.profile.historical
  const historyLots=p=>s.stock.filter(l=>p.sources.length===1&&l.source===p.sources[0]&&piece(p)===(l.pieces!=null))
  function balance(p){
    if(!historical)return remaining(p,s)
    const lots=historyLots(p)
    return lots.length?lots.reduce((n,l)=>n+Number(l.pieces??l.grams),0):null
  }
  const selected = active.find(p=>p.id===f.selected)
  const filtered = active.filter(p=>(!f.groupFilter||p.group_id===f.groupFilter) &&
    [p.name,...(p.aliases||[])].some(name=>norm(name).includes(norm(f.search))))
  if (selected) {
    const p = selected
    const lots = historical?historyLots(p):eligible(p,s)
    return stack(row(button('‹ All',()=>put('selected')(''),'text'),note(p.family)),title(p.name),resume,
      grid(stat('Price per '+(piece(p)?'piece':'kg'),pesos(p.price)),stat(historical?'Historical balance':'Available',qty(balance(p),p))),
      lots.map(l=>h('div',{className:'hc-soft',key:l.lot+l.location_id},
        row(bold(l.name),qty(l.pieces??l.grams,p)),note([l.location,conditions[l.condition]||'Condition pending',l.reference].filter(Boolean).join(' · ')))),
      !historical&&primary('Add to sale',()=>ui.add(p),!p.price||!remaining(p,s)||!!s.drafts.find(d=>d.id===ui.cart.draft)?.original.order),
      ask(ui,'product',p.id+' · version '+p.version),
      !piece(p)&&ui.admin&&p.sources.length===1&&h(Ledger,{ui,p,key:p.sources[0]}),
      fold('Try a sale without saving',h(StockPreview,{ui,p})),
      ui.admin && h(StockEditor,{ui,product:p,key:p.id}),
      ui.admin && fold('Edit product',h(ProductEditor,{ui,product:p,key:p.id})))
  }
  return stack(row(title('Products'),note(filtered.length+' of '+active.length)),
    resume,historical&&h(HistoricalStock,{stock:s.stock}),ui.admin&&h(CatalogImport,{ui}),ui.admin&&h(StockImport,{ui}),
    ui.admin&&!active.length&&box(bold('Set up your first item'),
      note(!s.groups.length?'Create a group to organize your catalog.':!s.locations.length?'Add a location for your stock count.':
        'Create a product with a unit and price. To sell by weight, link its stock source and enter the balance first.')),
    field('Find a product or alias',f.search,put('search'),{type:'search',placeholder:'Enter a name'}),
    pick('Show',f.groupFilter,items(s.groups,'All groups'),put('groupFilter')),
    filtered.map(p=>h('button',{type:'button',key:p.id,className:'hc-item',onClick:()=>put('selected')(p.id)},
      h('span',null,bold(p.name),note((ui.data.preferences?.favorites.includes(p.id)?'Favorite · ':'')+p.family)),h('span',null,bold(p.price?pesos(p.price)+' / '+(piece(p)?'pc':'kg'):'No price'),
        note(qty(balance(p),p))))),
    !filtered.length && note(active.length?'Try another name or group.':'No active products yet.'),
    ui.admin && stack(fold('New product',h(ProductEditor,{ui})),
      s.groups.length>0&&fold('Rename group',h(RenameGroup,{ui})),
      button('Review previous catalog',()=>{ui.selectQuery('candidates');ui.go('query')},'text'),
      ...[['group','Group'],['location','Location'],['source','Stock source']].map(([kind,name])=>
        fold('Create · '+name,field(name,f[kind],put(kind)),
          button('Review new record',()=>ui.prepare(kind+'.create',{id:randomUuid(),name:f[kind].trim()}),'',!f[kind]?.trim())))))
}

function RenameGroup({ui}){
  const groups=ui.data.catalog.groups
  const [f,put,set]=useForm({id:'',name:''})
  const current=groups.find(g=>g.id===f.id)
  const changed=current?.version!==f.version
  const duplicate=groups.some(g=>g.id!==f.id&&norm(g.name)===norm(f.name))
  return stack(pick('Group to edit',f.id,items(groups),id=>{
    const g=groups.find(g=>g.id===id)
    set({id,name:g?.name||'',version:g?.version})
  }),f.id&&stack(field('New group name',f.name,put('name'),{maxLength:80}),
    changed&&warn('The group changed. Select it again.'),
    duplicate&&warn('A group with this name already exists.'),
    note('Items in this group will display the new name. Check stock sources if the group identifies a species.'),
    primary('Review group name',()=>ui.prepare('group.update',{id:f.id,name:f.name.trim()},{group:f.version}),
      changed||duplicate||!f.name.trim()||current?.name===f.name.trim())))
}

function StageItem({ui}){
  const [f,put,set]=useForm({sourceLabel:'',sourceHash:'',legacyId:'',name:'',suggestedGroup:'',price:'',active:true,notes:''})
  const [busy,working]=useState(false)
  const [error,fail]=useState(false)
  async function source(e){
    const file=e.target.files?.[0]
    if(!file)return
    working(true)
    fail(false)
    put('sourceHash')('')
    try{
      if(file.size>15*1024*1024||!file.size)throw Error()
      const digest=await crypto.subtle.digest('SHA-256',await file.arrayBuffer())
      const sourceHash=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('')
      if(ui.current())set(old=>({...old,sourceHash,sourceLabel:old.sourceLabel||file.name.slice(0,160)}))
    }catch{fail(true)}finally{working(false)}
  }
  const valid=['sourceLabel','legacyId','name','suggestedGroup','notes'].every(k=>f[k].trim())&&
    /^[a-f0-9]{64}$/.test(f.sourceHash)&&(!f.price||units(f.price))
  function save(){
    const {price,...record}=f
    ui.prepare('catalog.stage',{...record,priceCentsPerKg:price?String(units(price)):null})
  }
  return fold('Add row for review',
    note('This device uses the list to identify the source. The file stays local. Only its checksum and the data in the row you review are saved.'),
    h('label',null,'Source list · up to 15 MiB',h('input',{type:'file',disabled:busy,onChange:source})),
    busy&&note('Calculating checksum…'),error&&warn('Could not read the file. Enter its checksum if you have it.'),
    fold('List checksum',field('File SHA-256',f.sourceHash,put('sourceHash'),{maxLength:64,disabled:busy})),
    field('List name',f.sourceLabel,put('sourceLabel'),{maxLength:160}),
    field('Row key',f.legacyId,put('legacyId'),{maxLength:160}),
    field('Name in list',f.name,put('name')),
    field('Suggested group',f.suggestedGroup,put('suggestedGroup'),{maxLength:80}),
    decimal('Previous price per kg · optional',f.price,put('price')),
    toggle('Item active in list',f.active,put('active')),
    field('Row notes',f.notes,put('notes'),{maxLength:500}),
    primary('Review source row',save,!valid||busy))
}

function Candidate({ui,item:c}){
  const groups=ui.data.catalog.groups
  const [f,put]=useForm({action:'',target:'',name:c.name,group:groups.find(g=>norm(g.name)===norm(c.suggestedGroup))?.id||'',
    price:decimalText(c.priceCentsPerKg),unit:'kg'})
  const creating=f.action==='create',link=f.action==='link'
  const products=ui.data.checkout.products
  const duplicate=creating&&products.some(p=>norm(p.name)===norm(f.name))
  const valid=f.action&&(!link||f.target)&&(!creating||f.name.trim()&&f.group&&!duplicate&&(!f.price||units(f.price)))
  function resolve(){
    const price=f.price?String(units(f.price)):null
    const product=creating?{id:randomUuid(),groupId:f.group,name:f.name.trim(),aliases:[],active:true,saleUnit:f.unit,
      priceCentsPerKg:f.unit==='kg'?price:null,priceCentsPerPiece:f.unit==='piece'?price:null,reason:'Add from reviewed catalog'}:null
    ui.prepare('catalog.resolve',{candidateId:c.id,action:f.action,productId:link?f.target:null,product},{candidate:c.version})
  }
  return box(row(bold(c.name),note({pending:'Needs review',accepted:'Imported',skipped:'Skipped'}[c.status])),
    note(c.sourceLabel+' · '+c.legacyId+' · '+c.suggestedGroup),note(c.notes),
    c.priceCentsPerKg!=null&&row('Previous price per kg',pesos(c.priceCentsPerKg)),
    !c.active&&warn('This item was inactive in the previous list.'),
    c.status==='pending'&&stack(pick('Action for '+c.name,f.action,{'':'Select',link:'Link and keep current price',create:'Create active product',skip:'Skip row'},put('action')),
      link&&pick('Link to',f.target,items(products),put('target')),
      creating&&stack(field('Product name',f.name,put('name')),
        pick('Product group',f.group,items(groups),put('group')),
        pick('Unit of sale',f.unit,{kg:'Kilogram',piece:'Piece'},unit=>{put('unit')(unit);put('price')('')}),
        decimal('Product price · optional',f.price,put('price')),
        duplicate&&warn('This product already exists. Consider linking it.'),
        note('This only creates the item. Enter the stock source and opening balance before selling.')),
      primary('Review decision',resolve,!valid)))
}

function Opening({ui}) {
  const [amount,setAmount] = useState('')
  const opening = units(amount)
  const {closed:last,registerId,multiple}=ui.data.checkout
  if(multiple&&!registerId)return box(title('No register assigned'),note('Ask an administrator to assign one in More → Registers and team.'))
  return stack(box(title('Start your shift'),note('Count the cash on hand before recording the first sale.'),
    multiple&&note('Register · '+labelId(registerId)),
    decimal('Opening cash counted',amount,setAmount),primary('Review opening',()=>ui.prepare('open',{opening,...(registerId?{registerId}:{})}),opening===null)),
    last && fold('Last close',...Object.keys(methods).map(m=>row(methods[m],pesos(last.counted[m])))))
}

function resumeDraft(d) {
  const rows = d.review?.rows || d.original.lineas.map((l,index)=>({index,product:l.product,
    weight:l.piezas?String(l.piezas):l.gramos?String(l.gramos/1000):''}))
  return {draft:d.id,version:d.review?.version??0,rows:rows.map(r=>{
    const original = d.original.lineas[r.index]
    return {index:r.index,id:r.product||'',count:r.weight,printed:original?.precio,approved:original?.product===r.product?original?.approval?.price:null}
  })}
}

function UnknownLine({ui,d,index,original,obsolete}){
  const [f,put]=useForm({source:'',group:'',price:original.precio?String(original.precio/100):''})
  if(original.piezas)return note('Add the product and stock in Products using pieces as the unit. Then return to this line and select it.')
  if(original.candidates.length)return note('Select the matching item from the list to approve it.')
  const openings=ui.data.inventory.sources.filter(s=>s.openingDocumented)
  const price=units(f.price)
  const grams=units(f.count,3)
  const create=f.source==='new'
  const valid=!obsolete&&f.group&&price&&f.source&&(!create||
    grams&&grams>=(original.gramos||0)&&f.location&&f.condition&&f.reference?.trim().length>=3)
  function prepare(){
    ui.prepare('resolve',{draft:d.id,index,request:d.requestId,product:null,group:f.group,price,
      source:create?null:f.source,...(create?{opening:{grams,locationId:f.location,reference:f.reference.trim(),
        date:ui.data.checkout.day.date,condition:f.condition}}:{})})
  }
  return block('soft',title('Create product for '+original.nombre),
    pick('Line item group',f.group,items(ui.data.catalog.groups),put('group')),
    decimal('Product price per kg',f.price,put('price')),
    pick('Deduct stock from',f.source,{...items(openings),
      ...(!d.original.historical&&!d.original.repeated?{new:'New source with opening count'}:{})},put('source')),
    create&&stack(note('Count the physical stock before taking payment. This step records the count and creates the product.'),
      decimal('Kilograms before sale',f.count,put('count')),
      pick('Count location',f.location||'',items(ui.data.inventory.locations),put('location')),
      pick('Condition at count',f.condition||'',{'':'Select',...conditions},put('condition')),
      field('Count reference',f.reference,put('reference'))),
    primary('Review new product',prepare,!valid))
}

function Sale({ui}) {
  const {checkout:s} = ui.data
  const summary=useRef(null)
  const focusNext=useRef(null)
  // Only move focus after an explicit choice. Refreshing stock must never select
  // the quantity again while the operator is typing.
  const selectOnce=key=>input=>{
    if(input&&focusNext.current===key){
      focusNext.current=null
      input.focus()
      input.select()
    }
  }
  const {cart,setCart} = ui
  const {rows} = cart
  const d = s.drafts.find(x=>x.id===cart.draft)
  const obsolete = cart.draft && (!d || cart.version!==(d.review?.version??0))
  const [filter,search] = useState('')
  const [f,put,reset] = useForm()
  const q = quotation(rows,s)
  const active = favoritesFirst(ui)
  const matching = active.filter(p=>[p.name,...(p.aliases||[])].some(x=>norm(x).includes(norm(filter))))
  const pay = payment(f,q.total)
  function update(next){
    const input = {...cart,rows:next}
    setCart(input)
    reset({})
  }
  const edit = (index,patch) => update(rows.map((r,i)=>i===index?{...r,...patch}:r))
  const frozen = !!d?.original.order
  const ready = q.valid && !obsolete && !d?.requested && (!d || q.total===d.original.total)
  const signature = JSON.stringify(q.lines.map(l=>l.line))
  const changed = f.signature && f.signature !== signature
  const review = d && {draft:d.id,version:cart.version,rows:rows.map(r=>({index:r.index??null,product:r.id,weight:r.count}))}
  const dateReview = !!cart.paper || (!!d?.original.document && s.day && d.original.date!==s.day.date)
  const askOwner = index => ui.prepare('request',{...review,indices:[index]})
  const exact = (q.total/100).toFixed(2)
  const quickPay = payment({cash:exact,received:f.tender||exact},q.total)
  const available=Object.entries(methods).filter(([k])=>ui.data.onboarding?.answers.payments.includes(k)??true)
  const chooseMethod=()=>wrap(...available.map(([k,name])=>button(name,()=>{
    focusNext.current=k==='cash'?'received':null
    reset({signature,[k]:exact})
  },'',!ready||!!changed)))
  const tenderChanged = !!f.tender && f.tenderVersion!==signature
  function sale(terms){
    if(!ready||!terms.payload)return
    ui.prepare('sale',{
      day:s.day.id,draft:d?.id??null,manual:!d,reviewVersion:cart.version??0,confirm:true,
      corrected:!frozen,reviewTotal:q.total,lines:q.lines.map(r=>r.line),...terms.payload,
      ...(cart.paper?{document:cart.paper.id,revision:cart.paper.version}:{}),
      evidence:{...(f.voucher&&terms.payload.card?{card:f.voucher}:{}),...(f.transferProof&&terms.payload.transfer?{transfer:f.transferProof}:{})},
      dateReviewed:!!f.dateReviewed,...(f.distinct?{distinct:true,distinctReview:'another-sale'}:{})
    })
  }
  if (!s.day) return h(Opening,{ui})
  if (s.day.date!==s.day.today) return box(warn('A previous shift is still open.'),button('View register',()=>ui.go('cash')))
  if (f.signature) return stack(
    row(title('Take payment'),button('‹ Edit receipt',()=>reset({}),'text')),
    box(...q.lines.map(l=>row(l.product?.name||'No product',pesos(l.amount))),row(bold('Sale total'),title(pesos(q.total)))),
    chooseMethod(),
    note('To split the payment, divide the total among the methods.'),
    grid(...Object.entries(methods).map(([k,name])=>decimal(name,f[k],put(k)))),
    !!units(f.cash) && stack(decimal('Cash received',f.received,put('received'),{ref:selectOnce('received')}),
      decimal('Net cash after rounding',f.netCash,put('netCash')),pay.payload && row('Change',bold(pesos(pay.change)))),
    !!units(f.card) && decimal('Actual card amount after rounding',f.netCard,put('netCard')),
    !!units(f.card)&&h(Capture,{ui,purpose:'voucher',value:f.voucher,onChange:put('voucher')}),
    !!units(f.transfer)&&h(Capture,{ui,purpose:'transfer',value:f.transferProof,onChange:put('transferProof')}),
    (!!units(f.card)||!!units(f.transfer)) && note('Card and bank payments are awaiting verification.'),
    pay.roundingConfirmed && block('soft',
      row('Cash difference',pesos(pay.payload.netCash-pay.payload.cash)),
      row('Card difference',pesos(pay.payload.netCard-pay.payload.card)),
      toggle('I confirm the pending rounding adjustments',f.round,put('round'))),
    dateReview && toggle('I checked the document date and shift',f.dateReviewed,put('dateReviewed')),
    (d?.original.repeated||ui.duplicate) && toggle('I verified this is a separate sale',f.distinct,put('distinct')),
    warn(changed||!ready?'The receipt changed. Review it again before taking payment.':pay.error),
    primary('Review payment',()=>sale(pay),!!changed||!ready||!pay.payload||pay.roundingConfirmed&&!f.round||
      dateReview&&!f.dateReviewed||(d?.original.repeated||ui.duplicate)&&!f.distinct))

  return stack(
    !rows.length && !cart.paper && s.drafts.length>0 && box(title('Pending sales'),s.drafts.map(x=>
      h('button',{type:'button',key:x.id,className:'hc-item',onClick:()=>setCart(resumeDraft(x))},
        h('span',null,bold(x.original.reference||labelId(x.id)),note(x.requested?'Awaiting review':x.original.lineas[0]?.nombre)),
        pesos(x.original.total)))),
    row(title(d?'Sale '+labelId(d.id):'Manual sale'),rows.length>0&&button('Leave receipt',()=>setCart({rows:[]}),'text')),
    rows.length>3&&button('Go to reviewed total',()=>summary.current?.focus(),'text'),
    !d&&h(Capture,{ui,purpose:'sale',value:cart.paper,onChange:paper=>setCart(old=>({...old,paper}))}),
    d?.original.document&&h(Capture,{ui,purpose:'sale',draft:true,key:d.id,value:{id:d.original.document,version:d.original.revision},
      onChange:paper=>setCart({rows:[],paper})}),
    ui.admin&&d?.original.document&&d.original.date&&d.original.date<s.day.date&&d.original.date<s.day.today&&
      fold('Archive a receipt from an earlier date',
        note('This will remove the receipt from pending sales. Its image will be kept for reference without affecting the register or inventory.'),
        primary('Review archiving without payment',()=>ui.prepare('archiveTicket',{draft:d.id,date:d.original.date}),!!obsolete)),
    !frozen && stack(field('Search to add',filter,search,{type:'search',placeholder:'Product or alias'}),
      wrap(...matching.slice(0,6).map(p=>button('+ '+p.name,()=>{
        focusNext.current=rows.length
        reset({})
        ui.add(p)
        search('')
      },'',!p.price||!remaining(p,s)))),
      matching.length>6 && note('Showing 6 of '+matching.length+'. Narrow your search.'),
      !matching.length && note('No matches. Check your products or add a new one.')),
    obsolete && (d?.review?box(
      warn('The review changed. Your edits have been kept but not applied.'),
      row('On this device','Revision '+cart.version),row('In the store','Revision '+d.review.version),
      ...d.review.rows.map((saved,i)=>{
        const local=rows.find(r=>r.index!=null&&r.index===saved.index)||(saved.index==null?rows[i]:null)
        const describe=(id,n)=>{const p=s.products.find(p=>p.id===id);return (p?.name||'Unidentified')+' · '+n+(p&&piece(p)?' pcs':' kg')}
        return local&&local.id===saved.product&&local.count===saved.weight?null:block('soft',bold('Line item '+(i+1)),
          row('Local',local?describe(local.id,local.count):'Missing'),row('Current',describe(saved.product,saved.weight)))
      }),
      button('Discard edits and open the current review',()=>{setCart(resumeDraft(d));reset({})})):
      warn('This receipt is no longer pending. Check the history before continuing.')),
    d && row(note('Original · '+(d.original.date||'No date')),bold(pesos(d.original.total))),
    rows.map((r,i)=>{
      const l=q.lines[i], p=l.product, original=d?.original.lineas[r.index]
      const allowed=original?active.filter(x=>original.candidates.includes(x.id)):active
      const pending=d?.pending.includes(r.index)
      return h('div',{key:i,className:'hc-box hc-ticket',role:'group','aria-label':'Line item '+(i+1)+' of '+rows.length+(p?' · '+p.name:'')},
        row(block('kicker','Line item '+(i+1)),!frozen&&button('Remove',()=>update(rows.filter((_,n)=>n!==i)),'text')),
        original && note(original.nombre+' · '+pesos(original.importe)),
        frozen?bold(p?.name||original?.nombre):pick('Item',r.id,items(allowed),v=>edit(i,{id:v,approved:null})),
        grid(frozen?stat('Quantity',qty(original.piezas??original.gramos,p||{})):decimal(p&&piece(p)?'Pieces':'Weight in kg',r.count,v=>edit(i,{count:v}),
          {ref:selectOnce(i),'aria-invalid':!!l.error,'aria-description':l.error||undefined}),
          stat('Unit price',pesos(l.line?.price))),
        l.error?warn(l.error):row(note('Remaining '+qty(l.after,p)),bold(pesos(l.amount))),
        d&&!d.requested&&original&&button('Request review',()=>askOwner(r.index),'',!!obsolete),
        pending && (ui.admin && p?primary('Review approval',()=>ui.prepare('resolve',{
          draft:d.id,index:r.index,request:d.requestId,product:p.id,productVersion:p.version,
          source:p.sources[0],group:p.group_id,price:original.precio||p.price,authorizePrice:!!original.precio
        }),!p.sources.length||!!obsolete):ui.admin&&original?h(UnknownLine,{ui,d,index:r.index,original,obsolete,key:d.requestId}):note('Waiting for an administrator.')),
        p && !obsolete && ask(ui,'line item '+(i+1),(d?'sale '+d.id+' · revision '+cart.version+' · ':'')+'product '+p.id+' · version '+p.version))
    }),
    rows.length>0 && h('div',{ref:summary,role:'group',tabIndex:-1,className:'hc-sum','aria-label':'Reviewed total'},
      stack(h('div',{'aria-live':'polite','aria-atomic':true},row('Reviewed total',bold(q.valid?pesos(q.total):'Pending'))),
      d&&q.valid&&d.original.total!==q.total&&warn('The sum differs from the original.'),
      !cart.draft&&!cart.paper&&!ui.duplicate&&available.length>0&&
        stack(note('Choose a payment method for the full amount.'),chooseMethod()),
      row(primary('Continue to payment',()=>reset({signature}),!ready),note('Split or custom payment')),
      !cart.draft&&!cart.paper&&!ui.duplicate&&(ui.data.onboarding?.answers.payments.includes('cash')??true)&&
        stack(decimal('Cash received if change is needed',f.tender,tender=>reset({...f,tender,tenderVersion:signature})),
          f.tender&&(tenderChanged?warn('The receipt changed. Check the cash received.'):
            quickPay.payload?row('Change',bold(pesos(quickPay.change))):warn(quickPay.error)),
          button(f.tender?'Review cash payment':'Review exact cash payment',()=>sale(quickPay),'',
            !ready||!quickPay.payload||!q.total||tenderChanged)),
      d&&!frozen&&button('Save review',()=>ui.prepare('saveReview',review),'',!!obsolete||d.requested),
      !d && !cart.paper && fold('Save as order',field('Order reference',f.reference,put('reference')),
        button('Review order',()=>ui.prepare('order.save',{action:'save',reference:f.reference.trim(),
          lines:q.lines.map(({line:l})=>({product:l.product,...(l.pieces?{pieces:l.pieces}:{grams:l.grams})}))}),'',!ready||!f.reference?.trim())))))
}

function Cash({ui}) {
  const {checkout:s} = ui.data
  const [f,put] = useForm({direction:'1',method:'cash'})
  if (!s.day) return h(Opening,{ui})
  const counted = Object.fromEntries(Object.keys(methods).map(k=>[k,units(f[k])]))
  const diffs = Object.keys(methods).filter(k=>counted[k]!=null&&counted[k]!==s.totals[k])
  const amount = units(f.amount)
  return stack(row(title('Today\'s register'),note(s.day.date)),
    grid(stat('Opening cash',pesos(s.day.opening)),stat('Sales · '+s.sales.filter(x=>!x.voided).length,pesos(s.sales.reduce((n,x)=>n+(x.voided?0:x.total),0)))),
    box(title('Expected amounts'),...Object.entries(methods).map(([k,name])=>row(name,bold(pesos(s.totals[k])))),
      ask(ui,'shift',s.day.id)),
    fold('Cash in or out',grid(pick('Transaction',f.direction,{'1':'Inflow','-1':'Outflow'},put('direction')),
      pick('Method',f.method,methods,put('method'))),decimal('Amount',f.amount,put('amount')),
      field('Reason',f.reason,put('reason')),field('Reference',f.ref,put('ref')),
      primary('Review transaction',()=>ui.prepare('move',{day:s.day.id,delta:amount*Number(f.direction),
        reason:f.reason.trim(),method:f.method,reference:f.ref||''}),!amount||!(f.reason?.trim().length>=3))),
    fold('Sales and transactions',s.sales.map(x=>h('details',{key:x.id},h('summary',null,labelId(x.id)+' · '+pesos(x.total)),
      stack(...x.lines.map(l=>row(l.name,pesos(l.amount))),h(EditSale,{ui,sale:x,key:x.version}),ask(ui,'sale',x.id)))),
      s.moves.map(x=>h('div',{key:x.id},row(x.reason,pesos(x.delta))))),
    fold('Payment checks · '+s.checks.filter(x=>x.verified==null).length+' pending',
      s.checks.map(c=>h('div',{key:c.sale+c.method,className:'hc-soft'},row(methods[c.method]+' · '+labelId(c.sale),pesos(c.expected)),
        note('Verified · '+pesos(c.verified)),
        ui.admin&&c.verified==null&&h(Verify,{ui,c})))),
    fold('Reconcile and close',note('Leave card or transfer blank until verified. Enter 0 only if you confirmed the amount.'),
      ...Object.entries(methods).map(([k,name])=>block('soft',row(bold(name),pesos(s.totals[k])),
        note('Rounding · positive '+pesos(s.summary[k].positive)+' · negative '+pesos(s.summary[k].negative)),
        decimal('Confirmed · '+name,f[k],put(k)),row('Difference',counted[k]==null?'Pending':pesos(counted[k]-s.totals[k])),
        diffs.includes(k)&&field('Reason for difference',f['note'+k],put('note'+k)))),
      primary('Review close',()=>ui.prepare('close',{day:s.day.id,counted,expected:s.totals,
        explanations:Object.fromEntries(diffs.map(k=>[k,{tag:'Otro',note:f['note'+k].trim()}]))}),
        counted.cash==null||Object.keys(methods).some(k=>!!f[k]&&counted[k]==null)||diffs.some(k=>!(f['note'+k]?.trim().length>=3)))))
}

function Verify({ui,c,sale}) {
  const [f,put] = useForm()
  return stack(decimal('Verified amount',f.amount,put('amount')),field('Verified reference',f.ref,put('ref')),
    !c.document&&h(Capture,{ui,purpose:c.method==='card'?'voucher':'transfer',value:f.proof,onChange:put('proof')}),
    button('Review verification',()=>ui.prepare('verifyPayment',{sale:c.sale,method:c.method,
      amount:units(f.amount),reference:f.ref.trim(),version:sale?.version??ui.data.checkout.sales.find(x=>x.id===c.sale).version,
      ...(f.proof?{document:f.proof}:{}),closed:!!sale?.closed_at,confirm:true}),
      '',units(f.amount)==null||!(f.ref?.trim().length>=3)))
}

const views = {orders:'Orders',history:'History',closures:'Closings',purchases:'Purchases',reports:'Report',recipes:'Recipes',candidates:'Previous catalog',
  transformations:'Production',movements:'Movements',customers:'Customers',registers:'Registers and team',inbox:'Pending'}
const status = {pending:'Pending',preparing:'In preparation',delivered:'Delivered'}
const searchViews=['purchases','orders','recipes','transformations','movements','candidates']
const defaults=view=>view==='reports'?{from:asDate(),to:asDate(),product:''}:
  view==='history'?{date:asDate(),method:'',search:''}:view==='closures'?{date:''}:searchViews.includes(view)?{q:''}:{}
function Query({ui}){
  const {queryView,selectQuery:select}=ui
  const choices=ui.data.profile.historical?(ui.admin?{reports:views.reports,candidates:views.candidates}:{history:views.history}):
    ui.admin?views:{orders:views.orders,history:views.history,closures:views.closures,inbox:views.inbox}
  const view=Object.hasOwn(choices,queryView)?queryView:Object.keys(choices)[0]
  return stack(pick('Look up',view,choices,select),
    h(QueryPage,{ui,view,key:view}))
}
function QueryPage({ui,view}){
  const [page,show]=useState(null)
  const [retry,again]=useState(0)
  const [f,put]=useForm(()=>defaults(view))
  const [params,apply]=useState(()=>defaults(view))
  const [trail,change]=useState([])
  const cursor=trail.at(-1)
  const entries=Object.entries({...params,...(cursor?{cursor}:{}),...(view==='closures'?{closures:'true'}:{})}).filter(([,v])=>!!v)
  if(view==='candidates')entries.push(['list','candidates'])
  const route=view==='closures'?'history':view==='candidates'?'catalog':view
  const path=view==='inbox'?'/inbox':'/query/'+route+(entries.length?'?'+new URLSearchParams(entries):'')
  const valid=view!=='reports'||f.from&&f.to&&f.from<=f.to
  const edited=JSON.stringify(f)!==JSON.stringify(params)
  const safeFilters=Object.entries(params).filter(([key,value])=>value&&['from','to','method','date'].includes(key))
    .map(([key,value])=>({from:'from',to:'to',method:'method',date:'date'}[key])+' '+(methods[value]||value))
  useEffect(()=>{
    let active=true
    show(old=>old?.path===path&&!old.failed?old:null)
    const queryData=ui.ctx.rest(path)
    const result=view==='registers'?Promise.all([queryData,ui.ctx.rest('/query/operators')]).then(([a,b])=>({...a,...b})):queryData
    result.then(data=>{
      if(active&&ui.current())show({path,data})
    }).catch(()=>{if(active)show({path,failed:true})})
    return ()=>{active=false}
  },[path,retry,ui.data.cursor])
  const data=page?.path===path&&page.data
  const routineEnabled=view==='inbox'&&!!data?.routines?.settings.enabled
  useEffect(()=>{
    if(routineEnabled)return ui.ctx.setInterval(()=>{if(ui.current()&&!document.hidden)again(n=>n+1)},60000)
  },[routineEnabled,ui.ctx])
  const next=data?.next||data?.pages?.[view==='purchases'?'notes':view]
  function submit(){if(valid){apply(f);change([]);again(x=>x+1)}}
  return stack(Object.keys(f).length>0&&h('form',{className:'hc-stack',onSubmit:e=>{e.preventDefault();submit()}},
      view==='reports'&&stack(grid(field('From',f.from,put('from'),{type:'date'}),field('To',f.to,put('to'),{type:'date'})),
        field('Product for report',f.product,put('product'),{type:'search'}),!valid&&warn('Enter a valid date range.')),
      ['history','closures'].includes(view)&&field('Opening date · leave blank for all',f.date,put('date'),{type:'date'}),
      view==='history'&&stack(field('Receipt number, reference or product',f.search,put('search'),{type:'search'}),
        pick('Payment method',f.method,{'':'All',...methods},put('method'))),
      searchViews.includes(view)&&field(view==='purchases'?'Find a note or payment':'Search in '+views[view],f.q,put('q'),{type:'search'}),
      h('button',{type:'submit',disabled:!valid},'Apply filters')),
    edited?note('Apply filters to view results.'):
    page?.failed?box(warn('This session cannot run this query.'),button('Retry',()=>again(retry+1))):
      !data?note('Looking up…'):h(QueryResult,{view,data,ui,key:path}),
    !edited&&(!!next||!!trail.length)&&row(button('Previous page',()=>change(trail.slice(0,-1)),'',!trail.length),
      note('Page '+(trail.length+1)),button('Next page',()=>change([...trail,next]),'',!next)),
    !edited&&data&&ask(ui,views[view],['view '+view,...safeFilters,'update '+ui.data.cursor].join(' · ')))
}
function QueryResult({view,data,ui}) {
  const [form,put] = useForm({method:'transfer'})
  if(view==='customers')return h(Customers,{ui,data})
  if(view==='candidates')return stack(title('Previous catalog'),note('Pending rows · '+data.pendingCount),
    h(StageItem,{ui}),...data.candidates.map(item=>h(Candidate,{key:item.id,item,ui})))
  if(view==='registers')return h(Registers,{ui,data})
  if(view==='inbox')return stack(title('Pending'),
    ...(data.exceptions||[]).map(item=>{
      const d=ui.data.checkout.drafts.find(x=>x.id===item.draft)
      const current=d&&(d.review?.version??0)===item.revision&&
        (item.pending===0?!d.requested:d.requestId===item.request)
      const occupied=ui.cart.rows.length>0
      return box(row(bold('Receipt '+labelId(item.draft)),note('Revision '+item.revision)),
        note(item.pending?(ui.admin?'Awaiting approval':'Waiting for an administrator')+' · '+item.pending+' of '+item.lines:'Approved. Review the sale before taking payment.'),
        !current?warn('Refresh to check the latest review.'):occupied?
          note('Finish or save the current sale before opening this receipt.'):
          button('Open receipt '+labelId(item.draft),()=>{ui.setCart(resumeDraft(d));ui.go('sale')}))
    }),
    ui.admin&&data.routines&&h(Routines,{ui,r:data.routines,reports:data.reports||[]}),
    ...((data.transferable||[]).filter(d=>uuid(d.id)).map(d=>fold('Another device · '+labelId(d.id),
      bold(operationNames[d.type]||d.type),note('Continuing here will disable the previous link. You will still need to review and confirm.'),
      button('Continue on this device',()=>ui.resume(d.id),'',Date.parse(d.expiresAt)<=Date.now())))),
    ui.data.profile.alerts&&ui.data.preferences?.alerts!==false?h(NoticeList,{ui}):note('Alerts are disabled for the business or profile.'),
    !ui.admin&&data.failed>0&&warn('Failed alerts · '+data.failed),
    ui.admin&&grid(stat('Overdue reminders',data.due),stat('Errors',data.failed)),
    ui.admin&&data.due>0&&button('View customers',()=>ui.selectQuery('customers')),
    !data.drafts.length&&note('No pending proposals.'),
    ...data.drafts.filter(d=>uuid(d.id)).map(d=>box(row(bold(operationNames[d.type]||d.type),note(labelId(d.operationId))),
      note('Expires at '+new Date(d.expiresAt).toLocaleTimeString('en-US')),
      button('Review proposal · '+labelId(d.id),()=>ui.review(d.id),'',Date.parse(d.expiresAt)<=Date.now()))))
  if(view==='closures')return h(Closures,{ui,data})
  if(view==='history') return stack(title('Sales history'),
    ui.admin&&h(ArchivedTickets,{ui}),
    data.items.length===0&&note('No sales on this date.'),
    data.items.map(x=>h('div',{className:'hc-box',key:x.draft},
      row(bold(x.reference||labelId(x.id||x.draft)),pesos(x.total)),
      note((x.id?'Recorded':'Under review')+' · '+(x.name||'Sale')+' · '+(x.day||'No shift')),
      x.id&&h(Ticket,{ui,id:x.id}),x.id&&ask(ui,'sale',x.id))),
    data.next&&note('More sales on the next page.'))
  if(view==='reports')return h(Report,{ui,data})
  if(view==='purchases') return stack(fold('New supplier',field('Name',form.name,put('name')),
    button('Review new record',()=>ui.prepare('supplier.save',{name:form.name.trim()}),'',!form.name?.trim())),
    data.suppliers.length>0&&h(Purchase,{ui,data}),
    title('Supplier balances'),data.suppliers.map(s=>h('div',{key:s.id},row(s.name,bold(pesos(s.balance))))),
    !data.suppliers.length && note('No suppliers yet.'),
    data.notes.map(n=>h(PurchaseNote,{ui,n,data,key:n.id})))
  const records=data[view]??[]
  return stack(row(title(views[view]),note(records.length+' records')),
    view==='movements'&&h(Movement,{ui,data}),
    view==='recipes'&&fold('New recipe',h(Recipe,{ui})),
    view==='transformations'&&fold('Record production',h(Production,{ui})),
    !records.length && note('No matching records yet.'),
    records.map(r=>{
      const next = (action,label) => button(label,()=>ui.prepare('order.save',{id:r.id,action},{order:r.version}))
      const v=r.versions?.[0]
      return h('div',{className:'hc-box',key:r.id},
        row(bold(r.reference||r.name||labelId(r.id)),view==='orders'?pesos(r.total):note(r.date||r.performedOn||'')),
        view==='orders' && stack(note(r.cancelled?'Canceled':status[r.status]+(r.sale?' · Paid':r.draft?' · At register':'')),
          ...r.lines.map(l=>row(l.nombre,pesos(l.importe))),
          !r.cancelled&&wrap(r.status==='pending'&&next('prepare','Prepare'),r.status==='preparing'&&next('deliver','Deliver'),
            !r.draft&&!r.sale&&next('checkout','Send to register'),!r.draft&&r.status!=='delivered'&&next('cancel','Cancel order'))),
        view==='recipes' && v && stack(note('Version '+v.version+' · '+v.outputSourceName),
          ...v.ingredients.map(l=>row(l.sourceName,qty(l.grams,{}))),row('Yield',qty(v.outputGrams,{})),v.instructions,
          r.versions.length>1&&fold('Previous versions',...r.versions.slice(1).map(prev=>box(
            bold('Version '+prev.version+' · '+prev.outputSourceName),
            ...prev.ingredients.map(l=>row(l.sourceName,qty(l.grams,{}))),row('Yield',qty(prev.outputGrams,{})),prev.instructions))),
          fold('Create new version',h(Recipe,{ui,recipe:r,key:r.version})),
          fold('Prepare recipe',h(Production,{ui,recipe:r,key:r.version}))),
        view==='transformations' && stack(row('Inflow',qty(r.inputGrams,{})),row('Outflow',qty(r.outputGrams,{})),row('Waste',qty(r.lossGrams,{}))),
        view==='movements' && stack(note(r.reason),qty(r.grams,{})),
        ask(ui,views[view],r.id))
    }))
}
function PaySupplier({ui,n}) {
  const [f,put] = useForm({method:'transfer'})
  const amount = units(f.amount)
  return stack(decimal('Payment',f.amount,put('amount')),pick('Payment method',f.method,methods,put('method')),
    field('Payment reference',f.ref,put('ref')),button('Review payment',()=>ui.prepare('supplier.pay',
      {note:n.id,amount,method:f.method,day:ui.data.checkout.day?.id??null,reference:f.ref.trim()}),'',
      !amount||amount>n.balance||!f.ref?.trim()||f.method==='cash'&&!ui.data.checkout.day))
}

const operationNames = {
  'onboarding.save':'Business settings','preferences.save':'Personal preferences',
  'routine.save':'Daily routine',
  'operator.pair':'Link another device',fromReading:'Prepare scanned receipt',
  'group.update':'Rename group','catalog.stage':'Catalog row','catalog.resolve':'Catalog decision',
  'channel.cost':'Additional lot cost',archiveTicket:'Archive receipt without payment',
  'recipe.save':'Recipe','prepare.confirm':'Preparation','transform.confirm':'Production',
  correctSale:'Sale correction',flagSale:'Sale for review',
  'count.record':'Stock count by weight','count.adjust':'Count adjustment','stock.move':'Movement by weight',
  'customer.save':'Customer record','customer.link':'Link sale',
  'register.create':'New register','register.assign':'Assign register','operator.add':'Add cashier','operator.revoke':'Revoke access',
  'profile.save':'Settings','group.create':'New group','product.create':'New product',
  'product.update':'Edit product','product.bind-sources':'Stock link',
  'source.create':'Stock source','location.create':'New location',
  'inventory.opening':'Opening count','piece.opening':'Opening piece count','order.save':'Order',
  'supplier.save':'Supplier','supplier.pay':'Supplier payment','purchase.receive':'Receive purchase',
  'piece.move':'Piece movement','piece.count':'Piece count','piece.adjust':'Count adjustment',
  open:'Open register',close:'Close register',
  move:'Register transaction',sale:'Sale',resolve:'Line item approval',request:'Review request',
  saveReview:'Receipt review',verifyPayment:'Payment verification'
}
const captions = {
  sourceLabel:'Previous list',sourceHash:'Checksum',legacyId:'Previous key',suggestedGroup:'Suggested group',
  notes:'Notes',candidateId:'Source row',lot:'Lot',
  newSource:'New source',newProduct:'New product',group:'Sales group',
  step:'Step',answers:'Business details',selection:'Selection',status:'Status',complete:'Setup complete',
  historical:'Historical practice',template:'Use suggestions',sector:'Business type',sectorLabel:'Business type name',example:'Example sale',policy:'Stock policy',units:'Units',practice:'Practice completed',
  alerts:'Alerts',tone:'Responses',payments:'Usual payment methods',favorites:'Favorites',initialView:'Home',density:'Spacing',
  agentName:'Assistant',voice:'Preferred voice',language:'Language',
  enabled:'Enabled',time:'Local time',minimums:'Minimums by location',unit:'Unit',itemId:'Item',minimum:'Minimum',
  transformation:'Production',recipeId:'Recipe',recipeVersion:'Recipe version',instructions:'Instructions',
  outputSourceId:'Output source',outputGrams:'Yield',inputs:'Inputs',outputs:'Outputs',
  lossGrams:'Waste',lossReason:'Reason for waste',ingredients:'Ingredients',movePayment:'Change payment method',
  from:'From',to:'To',actual:'Actual amounts',closed:'Shift closed',voided:'Void sale',confirm:'Approval',
  kind:'Operations',lotId:'Lot',destinationId:'Destination',countId:'Count',performedOn:'Date',
  opening:'Opening debt',exception:'Reason for match',source:'Source',species:'Species',presentation:'Package size',zeroBefore:'Zero prior balance',
  registerId:'Register',userId:'Person',previousRegisterId:'Previous register',code:'Public code',
  contact:'Contact',consent:'Consent',reminder:'Reminder',retentionUntil:'Retain until',document:'Document',evidence:'Proof of payment',
  name:'Name',reason:'Reason',reference:'Reference',sourceId:'Source',sourceIds:'Sources',
  productId:'Product',product:'Product',groupId:'Group',locationId:'Location',location:'Location',
  amount:'Amount',delta:'Transaction',price:'Price',priceCentsPerKg:'Price per kg',
  priceCentsPerPiece:'Price per piece',saleUnit:'Unit',date:'Date',observedOn:'Count date',
  lines:'Line items',rows:'Line items',aliases:'Other names',active:'Active',pieces:'Pieces',grams:'Weight',
  method:'Method',condition:'Condition',action:'Action',day:'Shift',draft:'Sale',id:'Receipt number',sale:'Sale',
  index:'Index',version:'Version',weight:'Quantity',total:'Total',cost:'Cost',note:'Note',supplier:'Supplier',
  expected:'Expected',counted:'Verified',explanations:'Reasons',tag:'Category',cash:'Cash',card:'Card',transfer:'Bank transfer'
}
function detail(ui,key,value) {
  const label=key==='evidence'&&typeof value==='string'?'Evidence':Object.hasOwn(captions,key)?captions[key]:key
  if(key==='payments'&&Array.isArray(value))return row(label,value.map(m=>methods[m]||String(m)).join(', '))
  if(key==='favorites'&&Array.isArray(value))return row(label,value.map(id=>ui.data.checkout.products.find(p=>p.id===id)?.name||labelId(id)).join(', ')||'None')
  if(key==='minimums'&&Array.isArray(value))return stack(bold(label),...value.map(rule=>{
    const choices=rule.unit==='piece'?ui.data.checkout.products:ui.data.inventory?.sources
    const item=choices?.find(x=>x.id===rule.itemId)?.name||labelId(rule.itemId)
    const location=ui.data.checkout.locations.find(x=>x.id===rule.locationId)?.name||labelId(rule.locationId)
    return row(item+' · '+location,bold(qty(rule.minimum,{saleUnit:rule.unit})))
  }))
  if(Array.isArray(value)) {
    if(!value.length) return null
    return stack(bold(label),...value.map((v,i)=>detail(ui,key==='sourceIds'?'sourceId':'#'+(i+1),v)))
  }
  if(value&&typeof value==='object') return block('soft',bold(label),
    ...Object.entries(value).map(([k,v])=>detail(ui,k,v)))
  if(value==null) return null
  const s=ui.data.checkout
  const collection={groupId:s.groups,group:s.groups,location:s.locations,locationId:s.locations,product:s.products,
    productId:s.products,destinationId:s.locations,outputSourceId:ui.data.inventory?.sources,sourceId:ui.data.inventory?.sources,source:ui.data.inventory?.sources}[key]
  const readable=Array.isArray(collection)&&collection.find(x=>x.id===value)?.name
  const choices={method:methods,from:methods,to:methods,condition:conditions,species,presentation,kind:movementKinds,saleUnit:{kg:'Kilogram',piece:'Piece'},
    sector:sectors,policy:inventoryPolicies,tone:tones,units:saleUnits,initialView:destinations,status:stepsStatus,
    language:{en:'English',es:'Spanish'},density:{normal:'Normal',compact:'Compact'},
    // Existing closing records and the API use these fixed category identifiers.
    tag:{Conteo:'Count','Medio de pago':'Payment method','Ticket pendiente':'Pending receipt',Otro:'Other'},
    action:{prepare:'Prepare',save:'Save',deliver:'Deliver',cancel:'Cancel',checkout:'Send to register',
      link:'Link and keep current price',create:'Create product',skip:'Skip'}}[key]
  let display=String(value)
  if (readable) display=readable
  else if(key==='source'&&Object.hasOwn(setupSources,value))display=setupSources[value]
  else if(key==='step')display=setupLabels[value]||String(value)
  else if (choices&&Object.hasOwn(choices,value)) display=String(choices[value])
  else if (typeof value==='boolean') display=value?'Yes':'No'
  else if (['grams','lossGrams','outputGrams'].includes(key)) display=qty(Number(value),{})
  else if (Object.hasOwn(methods,key)&&typeof value==='number')display=pesos(value)
  else if (['amount','delta','price','priceCentsPerKg','priceCentsPerPiece','total','cost'].includes(key)) display=pesos(value)
  else if (uuid(value)) display=labelId(value)
  return row(label,bold(display))
}
const decimalText=n=>n==null?'':(Number(n)/100).toFixed(2)
function editableFields(type,p){
  const fields=[]
  if(!['open','close','move','product.create','product.update','purchase.receive','supplier.pay','order.save','sale','correctSale','verifyPayment'].includes(type))return fields
  const money=(key,label,value=p[key],optional=false)=>fields.push({key,label,value:decimalText(value),money:true,optional})
  if(type==='open')money('opening','Proposed opening cash')
  if(type==='close')for(const [k,name] of Object.entries(methods))money(k,'Count of '+name,p.counted[k],k!=='cash')
  if(type==='move')money('delta','Transaction amount',Math.abs(p.delta))
  if(type==='supplier.pay'||type==='verifyPayment')money('amount','Proposed amount')
  if(type==='product.update'||type==='product.create'){
    const byPiece=p.saleUnit==='piece'
    money(byPiece?'priceCentsPerPiece':'priceCentsPerKg',byPiece?'Proposed price per piece':'Proposed price per kg')
  }
  if(type==='purchase.receive'&&!p.opening&&Array.isArray(p.lines))
    p.lines.forEach((line,i)=>money('cost'+i,'Line cost '+(i+1),line.cost))
  if(type==='sale'&&!p.roundingConfirmed&&!Object.keys(p.evidence||{}).length){
    for(const [k,name] of Object.entries(methods))money(k,'Assign to '+name,p[k]||0,true)
    money('received','Received from customer',p.received||0,true)
  }
  for(const [key,label] of [['reason','Proposed reason'],['reference','Proposed reference']]){
    if(typeof p[key]==='string')fields.push({key,label,value:p[key]})
  }
  return fields
}
function Revise({draft,fields,save,back,busy}){
  const {type,payload:p}=draft
  const [f,put]=useForm(()=>Object.fromEntries(fields.map(x=>[x.key,x.value])))
  const next={...p}
  let error=''
  for(const {key,label,money,optional} of fields){
    if(!money){
      next[key]=f[key].trim()
      if(p[key]&&!next[key])error ||= 'Complete this field '+label+'.'
      continue
    }
    const value=units(f[key])
    if(value==null&&!(optional&&!f[key]))error ||= 'Check the amount for '+label+'.'
    if(type==='sale'||type==='close'||type==='purchase.receive')continue
    if(!value&&type!=='open')error ||= 'Enter a positive amount.'
    next[key]=key==='delta'?Math.sign(p.delta)*value:key.startsWith('priceCents')?String(value):value
  }
  const extra=[]
  if(type==='purchase.receive'&&!p.opening){
    next.lines=p.lines.map((line,i)=>({...line,cost:units(f['cost'+i])}))
    if(next.lines.some(l=>!l.cost))error ||= 'Each line needs a positive cost.'
    next.total=next.lines.reduce((sum,line)=>sum+line.cost,0)
    extra.push(row('New total',bold(pesos(next.total))))
  }
  if(type==='sale'&&Object.hasOwn(f,'cash')){
    const pay=payment(f,p.reviewTotal)
    if(pay.error)error ||= pay.error
    else if(!units(f.cash)&&units(f.received))error ||= 'If no cash was paid, leave the received amount at zero.'
    else {
      Object.assign(next,pay.payload)
      extra.push(row('Sale total',bold(pesos(p.reviewTotal))),row('Change',bold(pesos(pay.change))))
    }
  }
  if(type==='close'){
    next.counted={}
    next.explanations={}
    for(const [k,name] of Object.entries(methods)){
      const count=units(f[k])
      next.counted[k]=count
      if(count==null||count===p.expected[k])continue
      const reason=f['note'+k]??p.explanations?.[k]?.note??''
      extra.push(row('Difference · '+name,pesos(count-p.expected[k])),
        field('Reason · '+name,reason,put('note'+k)))
      if(reason.trim().length<3)error ||= 'Explain each closing discrepancy.'
      next.explanations[k]={tag:p.explanations?.[k]?.tag||'Otro',note:reason.trim()}
    }
  }
  return stack(title('Edit proposal'),note('Updating invalidates the previous link. The transaction will still need confirmation.'),
    ...fields.map(({key,label,money},i)=>money?decimal(label,f[key],put(key),{autoFocus:i===0}):
      field(label,f[key],put(key),{autoFocus:i===0,maxLength:200})),...extra,warn(error),
    primary('Update proposal',()=>save(next),!!error||busy||JSON.stringify(next)===JSON.stringify(p)),
    button('Cancel edits',back,'',busy))
}

function Review({ui,draft,back,confirm,busy}) {
  const {type,payload:p}=draft
  const [editing,edit]=useState(false)
  const [simulation,preview]=useState()
  const [checking,setChecking]=useState(false)
  async function simulate(){
    if(!ui.current()||checking)return
    setChecking(true)
    try{
      const result=await ui.ctx.rest('/simulate',{method:'POST',body:{id:draft.id}})
      if(!result.simulated||result.type!==type||!result.impact)throw Error()
      if(ui.current())preview(result.impact)
    }catch{if(ui.current())preview(false)}
    finally{setChecking(false)}
  }
  const [now,setNow] = useState(Date.now)
  useEffect(()=>ui.ctx.setInterval(()=>setNow(Date.now()),1000),[ui.ctx])
  const expires=Date.parse(draft.expiresAt)
  const products=ui.data.checkout.products
  const name=key=>products.find(x=>x.id===key)?.name||labelId(key)
  const valid=expires>now && draft.generation===ui.data.generation
  const item=type==='product.update'&&products.find(x=>x.id===p.id)
  const stale=type==='product.update'&&(!item||item.version!==draft.expectedVersions?.product)
  const line=type==='resolve'&&ui.data.checkout.drafts.find(d=>d.id===p.draft)?.original.lineas[p.index]
  const malformed=(type==='sale'&&(!Array.isArray(p.lines)||p.lines.some(l=>!uuid(l?.product))))||
    (type==='close'&&(!p.expected||!p.counted))||(type==='resolve'&&!uuid(p.product)&&!(p.product===null&&uuid(p.group)&&line))
  if(malformed) return box(warn('Cannot review this proposal. Request a new one.'),button('Back',back))
  const fields=editableFields(type,p)
  if(editing&&valid&&!stale)return box(h(Revise,{draft,fields,busy,back:()=>edit(false),save:ui.revise}))
  return box(block('kicker','Review before saving'),title(operationNames[type]||type),
    item&&row('Current price of '+item.name,pesos(item.price)),
    stale&&warn('The product changed since this proposal was prepared. Check the product again.'),
    type==='onboarding.save'&&p.answers?.sector&&policyChange(ui.data.profile,p.answers.sector),
    type==='onboarding.save'&&p.answers?.historical&&!ui.data.profile.historical&&
      warn('Historical practice mode is permanent. You will need another store to open a register and sell.'),
    type==='sale'&&stack(...p.lines.map(l=>row(name(l.product),qty(l.pieces??l.grams,{saleUnit:l.pieces?'piece':'kg'})+' × '+pesos(l.price))),
      ...Object.entries(methods).filter(([m])=>p[m]>0).map(([m,n])=>row(n,pesos(p[m]))),
      p.cash>0&&row('Received',pesos(p.received)),p.cash>0&&row('Change',pesos(p.received-p.netCash)),
      p.roundingConfirmed&&row('Pending rounding adjustment',pesos(p.netCash-p.cash+p.netCard-p.card)),
      p.document&&detail(ui,'document',p.document),p.evidence&&Object.keys(p.evidence).length>0&&detail(ui,'evidence',p.evidence),
      row('Total',title(pesos(p.reviewTotal)))),
    type==='close'&&stack(...Object.keys(methods).map(m=>block('soft',row(methods[m],bold(pesos(p.counted[m]))),
      note('Expected · '+pesos(p.expected[m])),p.explanations?.[m]&&note(String(p.explanations[m].note))))),
    type==='open'&&row('Opening cash',bold(pesos(p.opening))),
    type==='profile.save'&&stack(row('Business',p.name),row('Business type',sectors[p.sector]),row('Style',p.tone),
      policyChange(ui.data.profile,p.sector),
      row('Alerts',p.alerts?'Yes':'No'),row('Settings',p.onboarded?'Complete':'In progress')),
    type==='resolve'&&stack(p.product?row('Product',name(p.product)):row('New product',line.nombre),
      row('Line item',p.index+1),row('Approved price',pesos(p.price)),p.group&&detail(ui,'group',p.group),
      p.source&&detail(ui,'source',p.source),p.opening&&box(bold('Physical count before the sale'),detail(ui,'opening',p.opening)),
      p.createOwn&&warn('A separate stock source will be created.'),p.authorizeAlias&&warn('An alias will be added for this item.')),
    !['sale','open','close','profile.save','resolve'].includes(type) &&
      stack(...Object.entries(p).map(([key,value])=>detail(ui,key,value))),
    fold('Transaction details',note(draft.operationId),
      h('pre',{style:{whiteSpace:'pre-wrap',overflowWrap:'anywhere',fontSize:12}},draft.summary)),
    wrap(fields.length>0&&button('Edit proposal',()=>edit(true),'',busy||checking||!valid||stale),
      button('Simulate without saving'+(checking?'…':''),simulate,'',checking||busy||!valid||stale)),
    note('Only the transaction type and reference will be added to the current chat.'),
    button('Ask about this proposal',ui.askDraft,'text',busy||checking||!valid||stale),
    simulation===false&&warn('Could not verify the effect. Go back and check the current data.'),
    simulation&&block('soft',bold('Simulation · no changes saved'),
      ...Object.entries(simulation).filter(([,v])=>typeof v==='number').map(([k,v])=>detail(ui,k,v)),
      ...(simulation.changes||[]).map(x=>stack(note('Before'),detail(ui,x.field,x.before),note('Proposal'),detail(ui,x.field,x.after))),
      simulation.affectedProducts?.length>0&&note('Review these items · '+simulation.affectedProducts.map(p=>p.name).join(', ')),
      simulation.invalidated?.length>0&&warn('Check again · '+simulation.invalidated.map(i=>setupLabels[i]).join(', '))),
    valid?note('Valid until '+new Date(expires).toLocaleTimeString('en-US')):warn('The proposal expired. Review it again.'),
    primary(type==='sale'?'Confirm sale':'Confirm change',confirm,!valid||busy||checking||stale||simulation===false),
    button('Go back without confirming',back,'',busy||checking))
}

const messages = {
  HISTORICAL_ONLY:'Historical practice mode disables register activity, sales and live transactions.',
  HISTORICAL_LOCKED:'This store is reserved for historical practice. Use a different store for live operations.',
  HISTORICAL_REQUIRES_EMPTY_STORE:'To practice with a past snapshot, start a new store with no stock or transactions.',
  NO_HISTORICAL_STOCK:'Import historical lots before finishing setup.',
  NO_SELLABLE_PRODUCT:'In Products, check the price, stock source link and verified balance of at least one item for the selected business type and unit.',
  NOT_EDITABLE:'This proposal cannot be edited. Use the controls to create another.',
  CATALOG_DUPLICATE:'This name already exists in the catalog. Review the existing item.',
  CANDIDATE_ALREADY_STAGED:'This row is already recorded. Look up its key in the previous catalog.',
  DRAFT_EXPIRED:'The proposal expired. Review the record again.',
  DRAFT_UNAVAILABLE:'This proposal is no longer available. Refresh your inbox.',
  DEVICE_OR_OPERATOR_INVALID:'Check the device and cashier access.',
  REGISTER_UNASSIGNED:'Ask an administrator to check your register assignment.',
  REGISTER_OPEN:'Close the shift before enabling additional registers.',
  REGISTER_OCCUPIED:'Another cashier is assigned to this register.',REGISTER_REQUIRED:'Create a register for this cashier.',
  DEVICE_ALREADY_PAIRED:'This access code is already linked.',
  SIMILAR:'A similar note exists. Check the receipt number and document the difference.',
  EVIDENCE:'Make sure the evidence and its reference belong to a single transaction.',
  HISTORY:'Check the document date and shift.',INSUFFICIENT_STOCK:'Check available stock for this lot.',
  DECISION_EXPIRED_OR_INVALID:'This proposal is no longer valid. Review the data again.',
  DUPLICATE:'Possible duplicate. Check the history before continuing.',
  FORBIDDEN:'You do not have permission for this action.', UNAUTHORIZED:'Sign in again.',
  NOT_FOUND:'Record not found.', EXPIRED:'The proposal expired. Review it again.',
  STALE:'The data changed. Check the quantities and review again.',
  VERSION_CONFLICT:'A newer version is available. Reopen the record.',
  PRICE:'Check the approved price.', STOCK:'Insufficient balance.',
  SOURCE:'Check the stock source.', PAYMENT:'Review the payment breakdown.',
  DAY_EXPIRED:'Close the previous shift first.', OPEN:'A shift is already open.',
  INVALID:'Review the data before continuing.',INVALID_REQUEST:'Some data is missing or incorrectly formatted.'
}
function errorCode(error) {
  return Object.keys(messages).find(k=>new RegExp('\\b'+k+'\\b').test(String(error?.code||error?.message)))
}
function sessionKey(){
  const state=host.state
  return state.focusedStoredSessionId.get()||state.focusedSessionId.get()||'new'
}
function BoundWorkspace({ctx,inbox,connect}) {
  const epoch=useGatewayActivationEpoch()
  const owner=useValue(host.state.focusedSessionOwner)
  const connection=useValue(host.state.connectionId)
  const profile=useValue(host.state.profile)
  const stored=useValue(host.state.focusedStoredSessionId)
  const runtime=useValue(host.state.focusedSessionId)
  const sid=stored||runtime||'new'
  const local=!nativeProfile||(connection==='local'&&profile===nativeProfile)
  const ready=local&&owner&&owner.connectionId===connection&&owner.profile===(profile||'default')
  const current=()=>{
    const now=host.state.focusedSessionOwner.get()
    return gatewayActivationEpoch()===epoch && now?.connectionId===connection && host.state.connectionId.get()===connection &&
      now?.profile===owner?.profile && (host.state.profile.get()||'default')===now?.profile && sid===sessionKey()
  }
  return h('section',{className:'hc-market','aria-label':'Hermes Commerce',lang:'en-US'},h('style',null,styles),
    ready?h(Connection,{ctx,inbox,sid,current,key:JSON.stringify([epoch,connection,profile,sid])}):
      nativeProfile?h('article',null,block('kicker','Hermes Commerce'),title('Open your business'),
        note('To protect your information, this panel only opens with the local Commerce agent.'),
        primary('Open Commerce',connect),
        note('A new chat will open beside the panel. No message will be sent.')):
        h('article',null,title('Select the business agent'),note('The chat must belong to the active connection.')))
}

function Connection({ctx,inbox,sid,current}) {
  const [data,setData]=useState()
  const [incompatible,setIncompatible]=useState(false)
  const [failed,setFailed]=useState(false)
  const [refresh,trigger]=useState(0)
  const reload=()=>trigger(x=>x+1)
  useEffect(()=>{
    let active=true,loading=false,polling=false,cursor=null
    async function read(){
      if (loading||!active||!current()) return
      loading=true
      try {
        const next=await ctx.rest('/state',{timeoutMs:10000})
        if (!active||!current()) return
        if(next?.protocol!==protocol){
          setData(undefined)
          setFailed(false)
          setIncompatible(true)
          return
        }
        setIncompatible(false)
        if (!next?.profile||!next.userId||!next.businessId||!uuid(next.generation)||!['admin','cashier'].includes(next.role)
          ||!Array.isArray(next.checkout?.products)||!Array.isArray(next.checkout?.stock)) throw Error('state')
        setData(next)
        cursor=next.cursor
        setFailed(false)
      } catch {
        if (active&&current()) setFailed(true)
      } finally {loading=false}
    }
    async function events(){
      if(!active||loading||polling||!current()||!Number.isSafeInteger(cursor)||document.hidden||!document.hasFocus())return
      polling=true
      try{
        const updates=await ctx.rest('/events?after='+cursor,{timeoutMs:2500})
        if(active&&current()&&updates.items?.length)await read()
      }catch(e){if(active&&['FORBIDDEN','UNAUTHORIZED'].includes(errorCode(e)))await read()}
      finally{polling=false}
    }
    const poll=ctx.setInterval(events,750)
    window.addEventListener('focus',events)
    const cancel=ctx.setInterval(read,12000)
    const off=ctx.onEvent('plugin.hermes-comercio.changed',read)
    void read()
    return ()=>{active=false;cancel();off();poll();window.removeEventListener('focus',events)}
  },[refresh])
  if(incompatible)return h('article',null,title('Incompatible version'),
    warn('This panel requires version '+protocol+' of the Commerce protocol. Update the service and plugin together.'),
    primary('Check again',reload))
  if(failed) return h('article',null,title('Could not verify access'),
    warn('Check the connection and local service. Unanswered requests will be checked when you return.'),
    primary('Check connection',reload))
  if(!data) return h('article',{role:'status'},'Opening your business…')
  const scope=[data.businessId,data.userId,data.generation,data.role].join('/')
  return h(Market,{ctx,inbox,sid,current,data,scope,key:scope+'/'+(data.checkout.registerId||''),reload})
}

const screens={products:ProductList,sale:Sale,cash:Cash,query:Query,setup:Setup}
function Market({ctx,inbox,sid,current,data,scope,reload}) {
  const admin=data.role==='admin'
  const s=data.checkout
  const [screen,go]=useState(admin&&(!data.profile.onboarded||data.onboarding?.complete===false)?'setup':
    s.drafts.length?'sale':data.preferences?.initialView||'sale')
  const historical=!!data.profile.historical
  const view=historical&&['sale','cash'].includes(screen)?'products':screen
  const [queryView,selectQuery]=useState('orders')
  const [cart,setCart]=useState({rows:[]})
  const [revision,redraw]=useState(0)
  const [draft,setDraft]=useState(null)
  const [receipt,done]=useState(null)
  const [readDraft,setReadDraft]=useState(null)
  const [busy,working]=useState(false)
  const [error,fail]=useState('')
  const [duplicate,setDuplicate]=useState(false)
  const [context,refer]=useState(null)
  const [message,tell]=useState('')
  const storageKey='pending/'+scope
  const [pending,remember]=useState(()=>{
    const p=ctx.storage.get(storageKey,null)
    return uuid(p?.id)&&uuid(p?.operationId)?p:null
  })
  const lock=useRef(false)
  const active=useRef(true)
  const request=useValue(inbox)
  const top=useRef(null)
  useEffect(()=>{active.current=true;return ()=>{active.current=false}},[])
  useEffect(()=>{top.current?.focus({preventScroll:false})},[view,draft,pending,receipt])
  const live=()=>active.current&&current()
  useEffect(()=>{
    if(!readDraft)return
    const found=s.drafts.find(d=>d.id===readDraft)
    if(found){setCart(resumeDraft(found));setReadDraft(null)}
  },[s.drafts,readDraft])

  function registerPending(p) {
    if(p) {
      ctx.storage.set(storageKey,p)
      if(ctx.storage.get(storageKey,null)?.operationId!==p.operationId) throw Error('No storage')
    } else ctx.storage.remove(storageKey)
    remember(p)
  }
  async function guarded(action) {
    if(lock.current||!live()) return
    lock.current=true
    working(true)
    fail('')
    tell('')
    try {await action()}
    catch(error) {
      if(!live()) return
      const code=errorCode(error)
      if(code==='DUPLICATE') setDuplicate(true)
      fail(messages[code]||'Could not verify the result. Check the connection to the store.')
      if(code==='FORBIDDEN'||code==='UNAUTHORIZED') reload()
    } finally {
      lock.current=false
      if(live()) working(false)
    }
  }
  const post=(path,body)=>ctx.rest(path,{method:'POST',body,timeoutMs:15000})
  const openProducts=useRef(null)
  const focusProduct=useRef('')
  function prepare(type,payload,expectedVersions={},target) {
    if (pending||draft) return
    void guarded(async()=>{
      const body={type,payload,expectedVersions,operationId:randomUuid(),generation:data.generation}
      const proposal=await post('/prepare',body)
      if(type==='onboarding.save'&&target!==undefined)openProducts.current={operationId:body.operationId,target}
      if (!uuid(proposal.id)||!proposal.expiresAt) throw Error('INVALID')
      if(live()) setDraft({...body,id:proposal.id,summary:proposal.summary,expiresAt:proposal.expiresAt})
    })
  }
  useEffect(()=>{
    if (!request || request.sid!==sid || !current() || busy || draft || pending || receipt) return
    inbox.set(null)
    void guarded(async()=>{
      const proposal=await ctx.rest('/drafts/'+request.id)
      if(!live()) return
      if(proposal.id!==request.id||proposal.generation!==data.generation||!uuid(proposal.operationId)||
        typeof proposal.type!=='string'||!proposal.payload||typeof proposal.summary!=='string') throw Error('STALE')
      const previous=await ctx.rest('/operations/'+proposal.operationId)
      if(!live()) return
      if(previous?.result) done({type:proposal.type,operationId:proposal.operationId,result:previous.result})
      else if(previous?.pending) setDraft(proposal)
      else throw Error('INVALID')
    })
  },[request,busy,draft,pending,receipt])
  function settle(attempt,result){
    if(!result||typeof result!=='object') throw Error('INVALID_RECEIPT')
    registerPending(null)
    done({...attempt,result})
    setDraft(null)
    setDuplicate(false)
    if(['sale','close','request','resolve','saveReview','order.save','archiveTicket'].includes(attempt.type)) setCart({rows:[]})
    if(attempt.type==='profile.save'||attempt.type==='onboarding.save'&&result.complete) go('products')
    if(attempt.operationId===openProducts.current?.operationId){
      focusProduct.current=openProducts.current.target
      openProducts.current=null
      go('products')
    }
    if(attempt.type==='open') go('sale')
    if(attempt.type==='fromReading'){go('sale');setCart({rows:[]});setReadDraft(result.draft)}
    if(attempt.type==='sale'||attempt.type==='close') go('cash')
    redraw(v=>v+1)
    reload()
  }
  function confirm(){
    void guarded(async()=>{
      if(!draft||Date.parse(draft.expiresAt)<=Date.now()) throw Error('EXPIRED')
      const attempt={id:draft.id,operationId:draft.operationId,type:draft.type}
      const other=ctx.storage.get(storageKey,null)
      if(other&&other.operationId!==attempt.operationId){remember(other);return}
      registerPending(attempt)
      try {
        const reply=await post('/confirm',{id:draft.id})
        if(live()) settle(attempt,reply.result)
      } catch(e) {
        // Only a definitive business rejection permits editing. An uncertain response keeps its ID.
        if(live()&&errorCode(e)) {registerPending(null);setDraft(null);reload()}
        throw e
      }
    })
  }
  function recover(){
    void guarded(async()=>{
      const response=await ctx.rest('/operations/'+pending.operationId)
      if(!live()) return
      if(response?.result) settle(pending,response.result)
      else if(response?.pending) {
        const saved=await ctx.rest('/drafts/'+pending.id)
        if(!live()) return
        if(saved.generation!==data.generation||saved.operationId!==pending.operationId||saved.id!==pending.id) throw Error('STALE')
        registerPending(null)
        setDraft(saved)
        tell('No receipt yet. We kept the same proposal for review.')
      } else throw Error('INVALID_RECEIPT')
    })
  }
  function ask(name,ref) {
    refer({name,ref,day:s.day?.id})
    tell('')
  }
  function insert(){
    if(context.day!==s.day?.id){refer(null);tell('The shift changed. Select the record again.');return}
    void guarded(async()=>{
      const ok=await host.composer.insertText(sid,'Look up '+context.name+' ('+context.ref+'). ',{mode:'block'})
      if(live()) {
        tell(ok?'Reference added to the chat draft.':'Reopen this chat to insert the reference.')
        if(ok&&!context.pinned) refer(null)
      }
    })
  }
  const ui={data,admin,ctx,current,prepare,reload,focusProduct,ask,cart,setCart,duplicate,go,queryView,selectQuery,reset:()=>redraw(v=>v+1),
    askDraft:()=>guarded(async()=>{
      const ok=await host.composer.insertText(sid,'Explain this proposal for '+(operationNames[draft.type]||'Commerce')+
        ' ('+draft.id+') without confirming it. ',{mode:'block'})
      if(live())tell(ok?'Reference added to the chat draft.':'Reopen this chat to insert the reference.')
    }),
    revise:payload=>guarded(async()=>{
      const r=await post('/revise',{id:draft.id,payload})
      if(!uuid(r.id)||!r.expiresAt||r.id===draft.id)throw Error('INVALID')
      if(live())setDraft({...draft,id:r.id,summary:r.summary,expiresAt:r.expiresAt,payload})
    }),
    review:id=>inbox.set({id,sid}),
    resume:id=>guarded(async()=>{
      const result=await post('/resume',{id})
      if(!uuid(result.id))throw Error('DRAFT_UNAVAILABLE')
      if(live()){redraw(v=>v+1);inbox.set({id:result.id,sid})}
    }),
    add:p=>{
      setCart(old=>({...old,rows:[...old.rows,{id:p.id,count:piece(p)?'1':''}]}))
      go('sale')
    }}
  const tabs={...(historical?historicalDestinations:destinations),setup:admin?'Settings':'My profile'}
  const overlay=!!(pending||draft||receipt)
  // Mount the saved form only with the version acknowledged by the operator.
  // A later refresh from another writer still preserves local edits.
  const syncing=receipt?.type==='onboarding.save'&&data.onboarding?.version<receipt.result.version
  return h('article',{className:data.preferences?.density==='compact'?'hc-compact':''},
    row(block('kicker','Hermes Commerce'+(['test','demo'].includes(data.diagnostics?.purpose)?' · Lab':'')),button('Refresh',reload,'text',busy)),
    row(h('h1',{ref:top,tabIndex:-1},data.profile.name),
      h('em',null,h('span',{className:'hc-dot'}),historical?'Historical practice · Register disabled':s.day?'Register open':'Register closed')),
    note((admin?'Administration':'Counter')+' · '+(data.profile.sectorLabel||sectors[data.profile.sector]||'Commerce')+' · MXN'),
    error&&warn(error),h('div',{role:'status'},busy?'Checking service…':message),
    pending?box(title('Checking transaction'),note('Receipt number '+labelId(pending.operationId)),
      h('p',null,'Avoid charging twice. Look up this attempt to retrieve its result.'),
      primary('Retrieve result',recover,busy)):
    receipt?box(block('kicker','Record confirmed'),title(operationNames[receipt.type]||receipt.type),
      receipt.result.total!=null&&row('Total',bold(pesos(receipt.result.total))),
      receipt.result.change!=null&&row('Change',bold(pesos(receipt.result.change))),
      note('Receipt number · '+receipt.operationId),
      syncing&&note('Loading saved settings…'),
      historical&&receipt.type==='onboarding.save'&&receipt.result.complete&&bold('Historical practice complete'),
      primary('Continue',()=>done(null),syncing),
      receipt.type==='sale'&&button('New sale',()=>{done(null);go('sale')})):
    draft&&h(Review,{ui,draft,confirm,busy,key:draft.id,back:()=>{setDraft(null);fail('')}}),
    h('div',{hidden:overlay},stack(
      h('nav',{'aria-label':'Counter'},Object.entries(tabs).map(([v,label])=>
        h('button',{key:v,type:'button','aria-current':v===view?'page':undefined,disabled:busy,onClick:()=>{
          go(v);fail('');tell('');if(!context?.pinned)refer(null)
        }},label+(v==='sale'&&cart.rows.length?' · '+cart.rows.length:'')))),
      context&&block('soft',bold('Context · '+context.name),note(context.ref),
        wrap(button('Add to chat',insert,'',busy),button(context.pinned?'Unpin':'Pin',()=>refer({...context,pinned:!context.pinned})),
          button('Remove',()=>refer(null),'text'))),
      h('fieldset',{'aria-label':tabs[view],disabled:busy,style:{border:0,padding:0,margin:0,minWidth:0}},
        !syncing&&h(screens[view],{ui,key:view+revision}))))
  )
}

export default {
  id,name:'Hermes Commerce',description:'Catalog, sales and register alongside your conversation.',
  register(ctx){
    const inbox=atom(null)
    let close=null,disposed=false,connecting=false
    async function connect(){
      if(disposed||connecting||!nativeProfile)return
      connecting=true
      try {
        await host.newChat({connectionId:'local',profile:nativeProfile})
        if(!disposed) open()
      } catch {
        if(!disposed)host.notify({kind:'warning',message:'Select the local Commerce agent and reopen My business.'})
      } finally {connecting=false}
    }
    function open(){
      if(close) return host.revealPane('plugin-workspace:'+id)
      close=host.openWorkspace(id,{title:'My business',minWidth:'20rem',dock:{pane:'workspace',pos:'right'},
        render:()=>h(BoundWorkspace,{ctx,inbox,connect}),onClose:()=>{close=null;inbox.set(null)}})
    }
    ctx.onDispose(()=>{disposed=true;close?.()})
    const launcher=(label,action)=>h('button',{type:'button',onClick:action,title:label,
      style:{display:'inline-flex',alignItems:'center',gap:7,padding:'6px 9px',fontSize:13,fontWeight:600,
        color:'inherit',borderRadius:9,border:'1px solid var(--border)',cursor:'pointer'}},
      h('svg',{width:16,height:16,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.8,'aria-hidden':true},
        h('path',{d:'M4 10v11h16V10M2 9l2-6h16l2 6a3.3 3.3 0 0 1-6.7 0 3.3 3.3 0 0 1-6.6 0A3.3 3.3 0 0 1 2 9ZM9 21v-7h6v7'})),label)
    ctx.registerMany([
      {id:'composer',area:COMPOSER_AREAS.leading,render:()=>launcher('My business',open)},
      {id:'palette',area:PALETTE_AREA,data:{id:id+'.open',label:'Open my business',keywords:['store','register','sell'],run:open}},
      {id:'nav',area:SIDEBAR_NAV_AREA,data:{path:area,label:'My business',codicon:'organization'}},
      {id:'page',area:ROUTES_AREA,data:{path:area},render:()=>h(BoundWorkspace,{ctx,inbox,connect})},
      {id:'proposal',area:TRANSCRIPT_DIRECTIVE_AREA,data:{name:'comercio',
        render:({attrs,streaming,sessionId})=>!streaming&&uuid(attrs?.id)&&sessionId?
          launcher('Review proposal · '+labelId(attrs.id),()=>{
            if(nativeProfile&&(host.state.connectionId.get()!=='local'||host.state.profile.get()!==nativeProfile))return
            if(sessionId!==sessionKey()) return host.notify({kind:'warning',message:'Select the chat for this proposal.'})
            open()
            inbox.set({sid:sessionId,id:attrs.id})
          }):null}}
    ])
  }
}

const paperNames={sale:'Sales receipt',purchase:'Purchase invoice',voucher:'Card receipt',transfer:'Bank transfer receipt',archive:'Archived receipt'}
const accepted=['image/jpeg','image/png','image/webp']
const maxBytes=15*1024*1024
function photo(file){
  return new Promise((resolve,reject)=>{
    if(!accepted.includes(file.type)||!file.size||file.size>maxBytes) return reject(Error('FORMAT'))
    const reader=new FileReader()
    reader.onerror=()=>reject(Error('FORMAT'))
    reader.onload=()=>{
      const data=String(reader.result).split(',')[1]
      if(!data) return reject(Error('FORMAT'))
      resolve({data,mime:file.type})
    }
    reader.readAsDataURL(file)
  })
}

// Files stay in memory. Explicit upload to the plugin is distinct from recognition and from recording a sale.
function Capture({ui,purpose,value,onChange,draft=false}) {
  const [file,choose]=useState()
  const [docs,list]=useState([])
  const [error,fail]=useState('')
  const [busy,working]=useState(false)
  const [reading,read]=useState(null)
  const [retake,replace]=useState(false)
  const [slot,setSlot]=useState(1)
  const [pages,setPages]=useState(draft?null:1)
  const adding=retake==='append'
  const [original,display]=useState()
  const [zoom,magnify]=useState(false)
  const lock=useRef(false)
  const active=useRef(true)
  useEffect(()=>{active.current=true;return ()=>{active.current=false}},[])
  const live=()=>active.current&&ui.current()
  async function run(action,problem){
    if(lock.current||!live())return
    working(true)
    lock.current=true
    fail('')
    try {await action()} catch {if(live()) fail(problem)}
    finally {lock.current=false;if(live())working(false)}
  }
  function attach(doc){
    if(!live())return
    choose(null)
    read(null)
    replace(false)
    setSlot(doc?.slot||1)
    setPages(doc?.pageCount||1)
    display(null)
    list([])
    onChange(doc?{id:doc.id,version:doc.version}:null)
  }
  function upload(){
    void run(async()=>{
      const ref=await ui.ctx.rest('/capture',{method:'POST',timeoutMs:30000,body:{...file,purpose,generation:ui.data.generation}})
      if (ref.id!==file.id||ref.version!==(file.version??1)+1) throw Error()
      attach(ref)
      if(live()) display(file)
    },'Upload unconfirmed. Retry with the same file or look up the saved document.')
  }
  function restore(){
    void run(async()=>{
      const {documents}=await ui.ctx.rest('/documents')
      const recent=documents.filter(d=>d.purpose===purpose&&d.state==='open'&&uuid(d.id)&&d.version>=2)
      if(live()){
        list(recent)
        if(!recent.length)fail('No documents of this type available.')
      }
    },'Could not retrieve documents.')
  }
  function show(page=1){
    void run(async()=>{
      const doc=await ui.ctx.rest('/documents/'+value.id+'?slot='+page)
      if(doc.id!==value.id||doc.purpose!==purpose||doc.version!==value.version||
        !accepted.includes(doc.mime)||typeof doc.data!=='string'||doc.data.length>maxBytes*4/3+4)throw Error()
      if(live()){
        display(doc)
        setSlot(page)
        setPages(doc.pageCount||1)
      }
    },'Could not retrieve this version. Check the document.')
  }
  function recognize(){
    void run(async()=>{
      const response=await ui.ctx.rest('/recognize',{method:'POST',timeoutMs:45000,body:{id:value.id,version:value.version}})
      if(response.id!==value.id||response.version!==value.version||!response.kind)throw Error()
      if(live())read(response)
    },'The local scanner could not read this document. Enter the data manually.')
  }
  const safe=purpose==='sale'||purpose==='purchase'
  const preview=file||original
  return fold(paperNames[purpose]+(value?' · attached':' · attach'),
    note(safe?'Include only this document, without bank receipts or third-party data. Review the image before saving.':
      'Private proof of this payment. It stays out of the scanner and chat.'),
    adding?note('Add page '+(pages+1)+' in order. The scanner will read all pages.'):
      retake&&warn('Replacing this photo keeps the previous one on file. Review the line items against the new image before continuing.'),
    (!value||retake) && stack(h('label',null,'Photo or file · up to 15 MiB',h('input',{type:'file',accept:accepted.join(','),disabled:busy,
      onChange:e=>{
        const selected=e.target.files?.[0]
        e.target.value=''
        if(!selected)return
        choose(null)
        void run(async()=>{
          const blob=await photo(selected)
          if(live())choose({...blob,...(retake?{id:value.id,version:value.version,slot:adding?pages+1:slot}:{id:randomUuid()}),operationId:randomUuid()})
        },'Choose a JPEG, PNG or WebP up to 15 MiB.')
      }})),
      retake?button('Cancel retake',()=>{choose(null);replace(false)},'text',busy):button('Find saved documents',restore,'text',busy),
      docs.map(d=>h('button',{key:d.id,type:'button',disabled:busy,onClick:()=>attach(d)},
        labelId(d.id)+' · '+new Date(d.createdAt).toLocaleString('en-US')))),
    value&&note('Document '+labelId(value.id)+' · version '+value.version),
    value&&pages>1&&!retake&&pagePicker(pages,original?slot:null,show,busy),
    preview&&stack(h('div',{style:{maxHeight:'48vh',overflow:'auto'}},h('img',{alt:paperNames[purpose],
      style:{display:'block',width:zoom?'auto':'100%',maxWidth:zoom?'none':'100%',height:'auto'},
      src:'data:'+preview.mime+';base64,'+preview.data})),button(zoom?'Fit image':'View full size',()=>magnify(!zoom),'text')),
    file&&wrap(primary(adding?'Save new page':retake?'Save new version':'Save to store',upload,busy),button('Discard image',()=>choose(null),'',busy)),
    value&&!retake&&wrap(!original&&button('View original',()=>show(),'',busy),safe&&button('Scan locally',recognize,'',busy),
      safe&&!!pages&&pages<5&&button('Add page',()=>{replace('append');read(null)},'',busy),
      button('Retake photo',()=>{replace(true);read(null)},'',busy),
      !draft&&button('Unlink',()=>attach(null),'text',busy)),
    busy&&note('Processing document…'),warn(error),
    reading?.kind==='restricted'?warn('This document requires different handling. Check whether it is a payment receipt and correct the type before recording it.'):
      reading&&block('soft',bold('Unconfirmed scan'),
        h('pre',{style:{whiteSpace:'pre-wrap',font:'inherit'}},reading.text||'No text found.'),
        reading.kind===purpose&&reading.lines?.length>0?stack(
          note((reading.reference||'No receipt number')+' · '+(reading.date||'Check the date')),
          reading.repeated&&warn('A similar scan exists. Check the history before continuing.'),
          ...reading.lines.map(l=>row(l.nombre,qty(l.piezas??l.gramos,{saleUnit:l.piezas?'piece':'kg'}),pesos(l.importe))),
          row('Scanned total',bold(pesos(reading.total))),
          purpose==='sale'&&!draft&&(ui.cart.rows.length?note('Your manual entries are still here. Remove them first to start from the scan.'):
            button('Review scanned draft',()=>ui.prepare('fromReading',{document:value.id,version:value.version}),'',busy)),
          note(purpose==='purchase'?'Verify the amounts and complete each item.':'Check the scan before selecting products. Preparing the receipt does not record payment.')):
          note('Compare the text with the paper original. Enter the items in the transaction fields.')))
}

function Customers({ui,data}) {
  const [search,filter]=useState('')
  const [selected,edit]=useState('')
  const rows=data.customers.filter(c=>norm(c.name).includes(norm(search)))
  const person=data.customers.find(c=>c.id===selected)
  if(person||selected==='new')return stack(button('‹ Customers',()=>edit(''),'text'),
    h(CustomerForm,{ui,person,key:selected}))
  return stack(row(title('Customers'),button('New customer',()=>edit('new'))),
    field('Find customer',search,filter,{type:'search'}),
    !rows.length&&note('No matches in the list.'),
    rows.map(c=>h('button',{key:c.id,type:'button',className:'hc-item',onClick:()=>edit(c.id)},
      h('span',null,bold(c.name),note(c.consent?'Contact authorized':'No permission to contact')),
      c.reminder&&note(c.reminder))),
    data.customers.length>=100&&note('Showing up to 100 records.'))
}

function CustomerForm({ui,person}) {
  const [f,put,set]=useForm({name:person?.name||'',contact:person?.contact||'',consent:person?.consent||false,
    reminder:person?.reminder||'',retentionUntil:person?.retentionUntil||'',version:person?.version,sale:''})
  const [downloadError,fail]=useState(false)
  const [busy,working]=useState(false)
  const late=f.consent&&f.retentionUntil&&f.reminder>f.retentionUntil
  async function download(){
    if(!person||!ui.admin||busy||!ui.current())return
    working(true)
    fail(false)
    try{
      const data=await ui.ctx.rest('/query/customers?export='+person.id)
      if(data.customer?.id!==person.id||data.customer?.version!==f.version||!Array.isArray(data.sales))throw Error()
      if(!ui.current())return
      downloadFile('customer-'+labelId(person.id)+'.json',JSON.stringify(data,null,2),'application/json')
    }catch{fail(true)}finally{working(false)}
  }
  const changed=person?.version!==f.version
  const versions=person?{customer:f.version}:{}
  const available=ui.data.checkout.sales.filter(s=>!person?.sales.includes(s.id))
  function save(){
    ui.prepare('customer.save',{id:person?.id||randomUuid(),name:f.name.trim(),contact:f.consent?f.contact.trim():'',
      consent:f.consent,reminder:f.consent&&f.reminder?f.reminder:null,retentionUntil:f.retentionUntil||null},versions)
  }
  return stack(title(person?'Customer record':'Add customer'),
    changed&&warn('The record changed. Reopen it to edit the latest version.'),
    field('Customer name',f.name,put('name'),{maxLength:120}),
    toggle('The customer authorized storing contact details and linking sales',f.consent,
      consent=>set(old=>consent?{...old,consent}:{...old,consent,contact:'',reminder:'',sale:''})),
    f.consent&&stack(field('Contact',f.contact,put('contact'),{maxLength:160}),
      field('Internal reminder',f.reminder,put('reminder'),{type:'date'}),note('This action sends no messages.')),
    field('Retain until',f.retentionUntil,put('retentionUntil'),{type:'date'}),
    note('After this date, the record will be anonymized and its sales unlinked. Leave blank to keep the record indefinitely.'),
    late&&warn('Schedule the reminder before the record expires.'),
    person?.consent&&!f.consent&&warn('Saving will remove contact details and the reminder and unlink associated sales.'),
    primary('Review customer',save,!f.name.trim()||changed||!!late),
    ui.admin&&person&&fold('Private customer export',note('Includes the saved record and linked sales. Keep the file in a private place.'),
      button('Download customer JSON',download,'',changed||busy||person.consent!==f.consent),downloadError&&warn('Could not download the record. Refresh and reopen it.')),
    person?.consent&&f.consent&&box(title('Associated sales'),
      ...person.sales.map(s=>row('Sale '+labelId(s),ask(ui,'sale',s))),
      !person.sales.length&&note('No linked sales.'),
      available.length>0&&stack(pick('Sale from this shift',f.sale,items(available.map(s=>({id:s.id,name:labelId(s.id)+' · '+pesos(s.total)}))),put('sale')),
        button('Review sale link',()=>ui.prepare('customer.link',{id:person.id,sale:f.sale},versions),'',
          !f.sale||changed||f.name!==person.name||f.contact!==person.contact||f.reminder!==(person.reminder||'')))))
}

function Registers({ui,data}){
  const [f,put]=useForm({name:'',location:'',person:'',code:''})
  const {registers,assignments,operators,closures,totals}=data
  const active=operators.filter(o=>o.active)
  const blocked=registers.length===1&&!!registers[0].day
  const full=active.filter(o=>o.role==='cashier').length>=registers.length
  return stack(title('Registers and team'),
    ...registers.map(r=>box(row(bold(r.name),r.day?'Open · '+pesos(r.opening):'Closed'),
      note(labelId(r.id)+' · '+(ui.data.checkout.locations.find(l=>l.id===r.locationId)?.name||'Main')))),
    fold('New register',blocked&&warn('Close the shift before enabling multiple registers.'),
      field('Register name',f.name,put('name'),{maxLength:80}),
      pick('Register location',f.location,items(ui.data.checkout.locations),put('location')),
      button('Review new register',()=>ui.prepare('register.create',{id:randomUuid(),name:f.name.trim(),locationId:f.location}),'',
        blocked||!f.name.trim()||!f.location)),
    fold('Invite a cashier',note('Use the public code from the cashier\'s separate profile. Never share credentials.'),
      full&&warn('Each active cashier needs a register.'),
      field('Cashier name',f.person,put('person'),{maxLength:80}),
      field('Public code',f.code,put('code'),{autoComplete:'off',maxLength:64}),
      button('Review new cashier',()=>ui.prepare('operator.add',{name:f.person.trim(),code:f.code.trim()}),'',
        full||!f.person.trim()||!/^[a-f0-9]{64}$/.test(f.code.trim()))),
    ...active.map(person=>{
      const assignment=assignments.find(a=>a.userId===person.id)
      return h(Assignment,{key:person.id+'-'+assignment?.registerId,ui,data,person,previous:assignment?.registerId||null})
    }),
    fold('Today\'s closings · '+closures.length,row('Sales',pesos(totals.sales)),row('Cash counted',pesos(totals.countedCash)),
      ...closures.map(c=>row(registers.find(r=>r.id===c.registerId)?.name,pesos(c.reconciliation.sales)))))
}

function Assignment({ui,data,person,previous}){
  const [id,set]=useState(previous||'')
  const [code,change]=useState('')
  const cashier=person.role==='cashier'
  const allowed=data.registers.filter(r=>!cashier||!data.assignments.some(a=>a.role==='cashier'&&a.userId!==person.id&&a.registerId===r.id))
  return box(row(bold(person.name),note(cashier?'Counter':'Administration')),note(labelId(person.id)),
    data.registers.length>1&&stack(pick('Register for '+person.name,id,items(allowed,'Unassigned'),set),
      button((id?'Review assignment for ':'Remove assignment for ')+person.name,()=>ui.prepare('register.assign',
        {userId:person.id,registerId:id||null,previousRegisterId:previous}),'',(id||null)===previous)),
    cashier&&fold('Link another device',field('Public code of the other device',code,change,{autoComplete:'off',maxLength:64}),
      note('Both devices will share transactions for '+person.name+'.'),
      button('Review device link',()=>ui.prepare('operator.pair',{id:person.id,code:code.trim()},{operator:person.version}),'',
        !/^[a-f0-9]{64}$/.test(code.trim()))),
    cashier&&fold('Remove access',warn('Access will be revoked for '+person.name+' on their devices.'),
      button('Review revocation',()=>ui.prepare('operator.revoke',{id:person.id},{operator:person.version})) ))
}

const species={otro:'Other or not applicable',res:'Beef',cerdo:'Pork',pollo:'Chicken'}
const presentation={bulk:'Bulk',whole:'Whole carcass',half:'Half carcass',quarter:'Quarter carcass'}
const blankPurchaseLine=()=>({key:randomUuid(),item:'',count:'',cost:'',location:'',condition:'',species:'otro',presentation:'bulk'})
function Purchase({ui,data}){
  const [f,put]=useForm({supplier:'',date:asDate(),reference:'',total:'',exception:'',opening:false})
  const [rows,setRows]=useState(()=>[blankPurchaseLine()])
  const inventory=ui.data.inventory
  const selected=data.suppliers.find(x=>x.id===f.supplier)
  const choices=[...inventory.sources.filter(x=>x.openingDocumented).map(x=>({...x,name:x.name+' · kg'})),
    ...ui.data.checkout.products.filter(p=>p.active&&piece(p)).map(p=>({...p,name:p.name+' · piece',
      opened:inventory.counted.some(x=>x.id===p.id&&x.opened)}))]
  const expected={supplier:selected?.version}
  const total=units(f.total)
  const lines=[]
  const fields=rows.map((r,i)=>{
    const target=choices.find(p=>p.id===r.item)
    const perPiece=target&&piece(target)
    const quantity=units(r.count,perPiece?0:3)
    const cost=units(r.cost)
    const edit=key=>v=>setRows(prev=>prev.map(item=>item.key!==r.key?item:
      {...item,[key]:v,...(key==='item'?{count:'',zeroBefore:false}:{})}))
    const creating=r.item==='new'
    const saleName=(creating?r.sourceName:r.productName)?.trim()
    const product=r.create&&!perPiece
    const group=ui.data.catalog.groups.find(g=>g.id===r.group)
    if(!f.opening&&(target||creating&&r.sourceName?.trim()&&r.zeroBefore)&&quantity&&cost&&r.location&&r.condition&&
      (!perPiece||target.opened||r.zeroBefore)&&(!product||saleName&&units(r.price)&&group)){
      if(target)expected[target.id]=target.version
      if(product)expected[group.id]=group.version
      lines.push({cost,condition:r.condition,location:r.location,...(perPiece?
        {product:target.id,pieces:quantity,zeroBefore:!!r.zeroBefore}:
        {source:target?.id??null,grams:quantity,species:r.species,presentation:r.presentation,
          ...(creating?{newSource:{name:r.sourceName.trim(),zeroBefore:true}}:{}),
          ...(product?{newProduct:{name:saleName,price:units(r.price),group:group.id}}:{})})})
    }
    return h('div',{key:r.key,className:'hc-box'},
      row(bold('Line item '+(i+1)),rows.length>1&&button('Remove',()=>setRows(rows.filter(t=>t.key!==r.key)),'text')),
      pick('Item received',r.item,{...items(choices),new:'New stock source by weight'},edit('item')),
      creating&&stack(field('New source name',r.sourceName,edit('sourceName')),
        toggle('I confirmed the previous weight was zero',r.zeroBefore,edit('zeroBefore'))),
      !perPiece&&r.item&&toggle('Create a product for sale from this delivery',r.create,edit('create')),
      product&&stack(creating?note('The product will use the new source name.'):field('Product name for sales',r.productName,edit('productName')),
        pick('Sales group',r.group||'',items(ui.data.catalog.groups),edit('group')),
        decimal('Retail price per kg',r.price,edit('price'))),
      perPiece&&!target.opened&&toggle('I confirmed the previous piece count was zero',r.zeroBefore,edit('zeroBefore')),
      grid(decimal(perPiece?'Pieces received':'Kilograms received',r.count,edit('count')),decimal('Line item cost',r.cost,edit('cost'))),
      grid(pick('Destination',r.location,items(inventory.locations),edit('location')),
        pick('Status',r.condition,{'':'Select',...conditions},edit('condition'))),
      !perPiece&&grid(pick('Species',r.species,species,edit('species')),pick('Package size',r.presentation,presentation,edit('presentation'))))
  })
  const sum=lines.reduce((n,l)=>n+l.cost,0)
  const ready=selected&&f.date&&f.reference.trim()&&total&&(f.opening||(lines.length===rows.length&&sum===total))
  function receive(){
    ui.prepare('purchase.receive',{supplier:selected.id,reference:f.reference.trim(),date:f.date,opening:f.opening,lines,total,
      ...(!f.opening&&f.paper?{document:f.paper.id,revision:f.paper.version}:{}),exception:f.exception.trim()},expected)
  }
  return fold('Receive purchase or record prior debt',
    pick('Invoice supplier',f.supplier,items(data.suppliers),put('supplier')),
    toggle('Record prior debt only',f.opening,put('opening')),
    f.opening?warn('This increases the amount owed without changing stock.'):
      h(Capture,{ui,purpose:'purchase',value:f.paper,onChange:put('paper')}),
    grid(field('Issue date',f.date,put('date'),{type:'date'}),field('Supplier invoice number',f.reference,put('reference'))),
    decimal('Invoice total',f.total,put('total')),
    !f.opening&&stack(note('Choose a source with an opening count or a product sold by the piece.'),...fields,
      button('Add line item',()=>setRows([...rows,blankPurchaseLine()]),'',rows.length>=100),
      row('Sum of completed lines',bold(pesos(sum))),
      !!total&&sum!==total&&warn('The sum must match the invoice total.')),
    fold('Similar invoice found',field('What makes this one different',f.exception,put('exception'))),
    primary('Review delivery',receive,!ready))
}

const movementKinds={count:'Physical count',transfer:'Transfer',gift:'Gift',waste:'Waste'}
function Movement({ui,data}){
  const inv=ui.data.inventory
  const [f,put,set]=useForm({kind:'count',date:asDate(),lot:'',target:'',condition:''})
  const lots=[...inv.lots,...inv.pieceLots].map(l=>{
    const product=l.name||inv.sources.find(s=>s.id===l.sourceId)?.name
    const location=inv.locations.find(x=>x.id===l.locationId)?.name
    return {...l,key:[l.id,l.locationId,l.version].join('/'),label:[product,l.reference,location,labelId(l.id)].join(' · ')}
  })
  const lot=lots.find(l=>l.key===f.lot)
  const perPiece=!!lot?.productId
  const observed=f.kind==='count'
  const transfer=f.kind==='transfer'
  const n=units(f.count,perPiece?0:3)
  const before=lot?.pieces??lot?.grams
  const ready=lot&&f.date&&f.reference?.trim()&&f.reason?.trim()&&(perPiece||f.proof?.trim())&&
    (observed?n!==null&&f.condition:n>0&&before!=null&&n<=Number(before)&&(!transfer||f.target&&f.target!==lot.locationId))
  function send(){
    const common={reference:f.reference.trim(),reason:f.reason.trim()}
    if(perPiece){
      const p={...common,date:f.date,lotId:lot.id,pieces:n}
      ui.prepare(observed?'piece.count':'piece.move',observed?{...p,condition:f.condition}:
        {...p,kind:f.kind,...(transfer?{destinationId:f.target}:{})},{lot:lot.version})
      return
    }
    const base={...common,id:randomUuid(),evidence:f.proof.trim()}
    const line={lotId:lot.id,locationId:lot.locationId,version:lot.version,grams:String(n)}
    const destination=inv.lots.find(l=>l.id===lot.id&&l.locationId===f.target)
    if(observed)ui.prepare('count.record',{...base,observedOn:f.date,lines:[{...line,condition:f.condition}]})
    else ui.prepare('stock.move',{...base,...line,performedOn:f.date,kind:f.kind,destinationId:transfer?f.target:null,
      destinationVersion:transfer?destination?.version??null:null})
  }
  return stack(fold('Record movement or count',
    pick('Operations',f.kind,movementKinds,kind=>set(old=>({...old,kind,count:'',target:''}))),
    pick('Source lot',f.lot,items(lots.map(l=>({id:l.key,name:l.label}))),lot=>set(old=>({...old,lot,count:'',target:'',condition:''}))),
    f.lot&&!lot&&warn('The balance changed. Select the lot again.'),
    lot&&stack(note('Balance · '+qty(before,{saleUnit:perPiece?'piece':'kg'})+' · '+(conditions[lot.condition]||'Condition unknown')),
      grid(field('Movement date',f.date,put('date'),{type:'date'}),decimal(perPiece?'Quantity in pieces':'Quantity in kg',f.count,put('count'))),
      observed&&stack(pick('Observed condition',f.condition,{'':'Select',...conditions},put('condition')),
        note('Saving the count leaves the adjustment pending review.')),
      transfer&&pick('Transfer destination',f.target,items(inv.locations.filter(x=>x.id!==lot.locationId)),put('target')),
      field('Movement reference',f.reference,put('reference')),field('Reason for movement',f.reason,put('reason')),
      !perPiece&&field('Movement evidence',f.proof,put('proof')),
      primary('Review entry',send,!ready))),
    fold('Inventory counts',
      !inv.pieceCounts.length&&!data.counts.length&&note('No counts yet.'),
      ...[...inv.pieceCounts,...data.counts].map(c=>h(Adjustment,{ui,c,key:c.id,lots}))))
}
function Adjustment({ui,c,lots}){
  const [f,put]=useForm()
  const perPiece=!!c.lotId
  const lines=perPiece?[c]:c.lines
  const applied=perPiece?c.adjusted:!!c.adjustment
  const changed=lines.some(l=>!lots.some(r=>r.id===l.lotId&&r.locationId===l.locationId&&r.version===l.version))
  function apply(){
    ui.prepare(perPiece?'piece.adjust':'count.adjust',{countId:c.id,reason:f.reason.trim(),...(perPiece?{}:{evidence:f.proof.trim()})})
  }
  return box(row(bold(c.reference),note(c.date||c.observedOn)),note(c.reason),
    ...lines.map(l=>stack(note(lots.find(r=>r.id===l.lotId&&r.locationId===l.locationId)?.label||labelId(l.lotId)),
      row('Before',perPiece?l.before+' pcs':qty(l.beforeGrams,{})),row('Observed',perPiece?l.pieces+' pcs':qty(l.observedGrams,{})),
      note(conditions[l.condition||l.observedCondition]))),
    applied?note('Adjusted'):changed?warn('The lot changed. Count it again.'):
      stack(field('Reason for adjustment',f.reason,put('reason')),!perPiece&&field('Adjustment evidence',f.proof,put('proof')),
        button('Review adjustment',apply,'',!f.reason?.trim()||!perPiece&&!f.proof?.trim())))
}

function Ticket({ui,id}){
  const [open,show]=useState(false)
  const [sale,save]=useState()
  useEffect(()=>{
    if(!open)return
    let valid=true
    ui.ctx.rest('/query/history?sale='+id).then(t=>{
      if(valid&&ui.current())save(t.id===id?t:null)
    }).catch(()=>{if(valid)save(null)})
    return ()=>{valid=false}
  },[open,id,ui.data.cursor])
  return stack(button(open?'Hide sale':'View sale',()=>show(!open)),
    open&&(sale===null?warn('Could not retrieve this sale.'):!sale?note('Looking up…'):stack(
      row('Shift',sale.day+(sale.closed_at?' · Closed':' · Open')),
      ...sale.lines.map(l=>row(l.name,qty(l.pieces??l.grams,{saleUnit:l.pieces?'piece':'kg'})+' × '+pesos(l.price),pesos(l.amount))),
      sale.original?.document&&h(Original,{ui,id:sale.original.document,purpose:'sale',version:sale.original.revision}),
      h(EditSale,{ui,sale,key:sale.version}),
      ...sale.checks.map(c=>box(row(methods[c.method],pesos(c.expected)),note('Confirmed · '+pesos(c.verified)),
        c.document&&h(Original,{ui,id:c.document,purpose:c.method==='card'?'voucher':'transfer'}),
        ui.admin&&c.verified==null&&h(Verify,{ui,c,sale,key:sale.version}))))))
}

function EditSale({ui,sale:s}){
  const [f,put]=useForm({reason:'',kind:'flag',from:'',to:'',cash:(s.settlement.actual.cash/100).toFixed(2),
    card:(s.settlement.actual.card/100).toFixed(2),replacement:''})
  const [target,select]=useState(null)
  const link=s.voided&&!s.events.some(e=>e.result.replacement)
  const cancel=f.kind==='cancel'||link
  const move=f.kind==='move'&&!link
  const correct=f.kind==='correct'&&!link
  const flag=f.kind==='flag'&&!link
  const actual={cash:units(f.cash),card:units(f.card),transfer:s.settlement.actual.transfer}
  const available=Object.entries(methods).filter(([k])=>!s.checks.some(c=>c.method===k&&(c.verified!=null||c.document)))
  const changed=['cash','card'].some(k=>actual[k]!==s.settlement.actual[k])
  const replacement=f.replacement.trim()
  const valid=f.reason.trim().length>=5&&(flag||cancel&&f.accept&&(!replacement&&!link||target?.id===replacement)||
    move&&f.from&&f.to&&f.from!==f.to||correct&&changed&&['cash','card'].every(k=>!s.payments[k]||actual[k]>0))
  async function fetchTarget(){
    try{
      const t=await ui.ctx.rest('/query/history?sale='+replacement)
      if(ui.current())select(t.id===replacement&&t.day_id===s.day_id&&!t.voided&&!t.replacesSale&&!t.original?.order?t:false)
    }catch{if(ui.current())select(false)}
  }
  function submit(){
    const base={sale:s.id,version:s.version,reason:f.reason.trim()}
    if(flag)return ui.prepare('flagSale',base)
    ui.prepare('correctSale',{...base,closed:!!s.closed_at,confirm:true,voided:!!cancel,
      ...(move?{movePayment:{from:f.from,to:f.to}}:correct?{actual}:{}),
      ...(cancel&&replacement?{replacement,replacementVersion:target.version,linkOnly:!!link}:{})})
  }
  return stack(s.voided?warn('Voided · '+s.id):note('Receipt number · '+s.id),
    ...Object.entries(methods).filter(([k])=>s.payments[k]).map(([k,n])=>row(n,pesos(s.settlement.actual[k]))),
    ...s.events.map(e=>note(operationNames[e.type]+' · '+(e.result.reason||e.result.reference||''))),
    (!s.voided||ui.admin&&link&&!s.original?.order)&&fold(link?'Link replacement':'Review sale',
      !link&&ui.admin&&pick('Sale action',f.kind,{flag:'Flag for review',move:'Change payment method',
        correct:'Adjust actual amount',cancel:'Void incorrect sale'},put('kind')),
      !flag&&s.closed_at&&warn('The shift has closed. The adjustment will be recorded separately.'),
      move&&stack(pick('Original method',f.from,{'':'Select',...Object.fromEntries(available.filter(([k])=>s.payments[k]))},put('from')),
        pick('Correct method',f.to,{'':'Select',...Object.fromEntries(available.filter(([k])=>k!==f.from))},put('to')),
        note('This moves the entire payment. Methods with proof or verification are locked.')),
      correct&&stack(...['cash','card'].filter(k=>s.payments[k]).map(k=>decimal('Actual '+methods[k].toLowerCase(),f[k],put(k)))),
      cancel&&stack(!link&&warn('Voiding returns stock to its original lots and deducts revenue.'),
        s.day_id&&!s.original?.order&&stack(field('Full replacement receipt number'+(link?'':' · optional'),f.replacement,v=>{select(null);put('replacement')(v)}),
          button('Find replacement',fetchTarget,'',!uuid(replacement)||replacement===s.id),
          target===false&&warn('Verify that this is another valid sale from the same shift.'),
          target?.id===replacement&&row('Replacement · '+labelId(target.id),pesos(target.total))),
        toggle(link?'I reviewed the replacement':'I confirm the sale was recorded in error',f.accept,put('accept'))),
      field('Reason for review',f.reason,put('reason'),{maxLength:200}),
      button('Review sale change',submit,'',!valid)))
}

function useLines(seed){
  const [rows,set]=useState(()=>seed.map(x=>({...x,key:randomUuid()})))
  const edit=(row,key)=>value=>set(old=>old.map(r=>r.key===row.key?{...r,[key]:value}:r))
  const remove=row=>rows.length>1&&button('Remove',()=>set(rows.filter(r=>r.key!==row.key)),'text')
  const add=label=>button(label,()=>set([...rows,{key:randomUuid()}]),'',rows.length>=100)
  return {rows,edit,remove,add}
}
function Recipe({ui,recipe}){
  const v=recipe?.versions[0]
  const [f,put]=useForm({name:v?.name||'',instructions:v?.instructions||'',reason:'',output:v?.outputSourceId||'',
    yield:v?String(Number(v.outputGrams)/1000):''})
  const sources=items(ui.data.inventory.sources)
  const lines=useLines(v?v.ingredients.map(i=>({id:i.sourceId,weight:String(Number(i.grams)/1000)})):[{}])
  const ingredients=lines.rows.map(r=>({sourceId:r.id,grams:String(units(r.weight,3)||0)}))
  const total=ingredients.reduce((n,i)=>n+Number(i.grams),0)
  const output=units(f.yield,3)
  const valid=f.name.trim()&&f.instructions.trim()&&f.reason.trim()&&f.output&&output&&output<=total&&
    ingredients.every(i=>i.sourceId&&i.sourceId!==f.output&&Number(i.grams)>0)&&new Set(ingredients.map(i=>i.sourceId)).size===ingredients.length
  function save(){
    ui.prepare('recipe.save',{id:recipe?.id||randomUuid(),name:f.name.trim(),instructions:f.instructions.trim(),
      reason:f.reason.trim(),outputSourceId:f.output,outputGrams:String(output),ingredients},v?{recipe:v.version}:{})
  }
  return stack(field('Recipe name',f.name,put('name')),
    ...lines.rows.map(r=>box(grid(pick('Ingredient',r.id||'',sources,lines.edit(r,'id')),decimal('Ingredient weight in kg',r.weight,lines.edit(r,'weight'))),lines.remove(r))),
    lines.add('Add ingredient'),row('Total weight',qty(total,{})),
    grid(pick('Prepared product',f.output,sources,put('output')),decimal('Yield in kg',f.yield,put('yield'))),
    note('List each ingredient once. The prepared product needs its own stock source.'),
    h('label',null,'Instructions',h('textarea',{value:f.instructions,onChange:e=>put('instructions')(e.target.value),maxLength:2000,
      rows:4,style:{width:'100%',font:'inherit',background:'transparent',color:'inherit'}})),
    field('Reason for new version',f.reason,put('reason')),primary('Review recipe',save,!valid))
}

function Production({ui,recipe}){
  const v=recipe?.versions[0]
  const inventory=ui.data.inventory
  const [f,put]=useForm({reference:'',date:asDate(),reason:'',loss:''})
  const input=useLines(v?v.ingredients.map(i=>({source:i.sourceId,weight:String(Number(i.grams)/1000)})):[{}])
  const output=useLines(v?[{source:v.outputSourceId,weight:String(Number(v.outputGrams)/1000)}]:[{}])
  const sources=items(inventory.sources.filter(s=>s.openingDocumented))
  const locations=items(inventory.locations)
  const lots=inventory.lots.filter(l=>Number(l.grams)>0&&l.condition!=='unknown'&&
    (!v||v.ingredients.some(i=>i.sourceId===l.sourceId))).map(l=>({...l,key:[l.id,l.locationId,l.version].join('/'),
      name:[sources[l.sourceId],l.reference,locations[l.locationId],qty(l.grams,{})].join(' · ')}))
  const inputs=[],outputs=[]
  const used=new Map()
  const consumed=input.rows.map(r=>{
    const n=units(r.weight,3)
    const lot=lots.find(l=>l.key===r.lot)
    if(lot&&n){
      used.set(r.lot,(used.get(r.lot)||0)+n)
      if(used.get(r.lot)<=Number(lot.grams))inputs.push({lotId:lot.id,locationId:lot.locationId,grams:String(n),version:lot.version})
    }
    return box(pick('Input lot',r.lot||'',items(lots.filter(l=>!r.source||l.sourceId===r.source).map(l=>({id:l.key,name:l.name}))),input.edit(r,'lot')),
      r.source&&note(sources[r.source]||'This source needs a documented opening balance.'),
      decimal('Kilograms used',r.weight,input.edit(r,'weight')),
      r.lot&&!lot&&warn('The balance changed. Review the lot.'),
      lot&&used.get(r.lot)>Number(lot.grams)&&warn('Quantity exceeds available stock.'),input.remove(r))
  })
  const produced=output.rows.map(r=>{
    const n=units(r.weight,3)
    if(n&&sources[r.source]&&r.source&&r.location&&r.reference?.trim()&&r.condition)outputs.push({id:r.key,sourceId:r.source,
      locationId:r.location,grams:String(n),condition:r.condition,reference:r.reference.trim()})
    return box(pick('Output source',r.source||'',sources,output.edit(r,'source')),
      grid(field('Output lot',r.reference,output.edit(r,'reference')),decimal('Kilograms produced',r.weight,output.edit(r,'weight'))),
      grid(pick('Final location',r.location||'',locations,output.edit(r,'location')),
        pick('Final condition',r.condition||'',{'':'Select',...conditions},output.edit(r,'condition'))),output.remove(r))
  })
  const total=list=>list.reduce((sum,r)=>sum+Number(r.grams),0)
  const loss=total(inputs)-total(outputs)
  const match=!v||v.ingredients.every(i=>inputs.some(l=>lots.some(t=>t.id===l.lotId&&t.sourceId===i.sourceId)))&&outputs.some(r=>r.sourceId===v.outputSourceId)
  const valid=match&&f.reference.trim()&&f.date&&f.reason.trim()&&inputs.length===input.rows.length&&outputs.length===output.rows.length&&
    (loss===0||loss>0&&f.loss.trim())
  function save(){
    const transformation={id:randomUuid(),reference:f.reference.trim(),performedOn:f.date,reason:f.reason.trim(),inputs,outputs,
      lossGrams:String(loss),lossReason:loss?f.loss.trim():''}
    if(v)ui.prepare('prepare.confirm',{recipeId:recipe.id,recipeVersion:v.version,transformation})
    else ui.prepare('transform.confirm',transformation)
  }
  return stack(field('Production reference',f.reference,put('reference')),field('Production date',f.date,put('date'),{type:'date'}),
    note('Check the lots, their opening balances and the actual quantities before confirming.'),...consumed,input.add('Add input'),
    ...produced,output.add('Add output'),
    grid(stat('Inflow',qty(total(inputs),{})),stat('Outflow',qty(total(outputs),{}))),
    loss<0?warn('Output weight exceeds input weight.'):row('Calculated waste',qty(loss,{})),
    loss>0&&field('Reason for waste',f.loss,put('loss')),
    field('Reason for production',f.reason,put('reason')),primary('Review production',save,!valid))
}

function NoticeList({ui}){
  const [batch,set]=useState(null)
  const [message,tell]=useState('')
  const [busy,working]=useState(false)
  const lock=useRef(false)
  async function claim(ack){
    if(!ui.current()||lock.current||!ui.data.profile.alerts)return
    working(true)
    lock.current=true
    tell('')
    try{
      const body=ack?{lease:batch.lease,operations:batch.items.map(i=>i.operationId)}:{}
      const res=await ui.ctx.rest('/inbox/'+(ack?'ack':'claim'),{method:'POST',body})
      if(!ui.current())return
      if(ack){
        if(res.acknowledged!==body.operations.length)throw Error()
        set(null)
        tell('Alerts marked as read.')
      }else{
        if(!uuid(res.lease)||res.generation!==ui.data.generation||!Array.isArray(res.items))throw Error()
        if(res.items.length)set(res)
        else tell('No alerts available right now.')
      }
    }catch{tell('Could not check alerts. Refresh your inbox.')}
    finally{lock.current=false;working(false)}
  }
  return box(title('Business alerts'),h('div',{role:'status'},message),
    !batch?button('Check alerts',()=>claim(false),'',busy):
      stack(...batch.items.map(i=>row(operationNames[i.kind]||i.kind,note('Receipt number '+labelId(i.operationId)))),
        button('Mark as read',()=>claim(true),'',busy),button('Go back without marking',()=>set(null),'text',busy)))
}

const localStamp=value=>new Date(value).toLocaleString('en-US',{timeZone:'America/Mexico_City'})
function Closures({ui,data}){
  return stack(title('Closings by shift'),note('Times use Central Mexico time. Each closing retains the figures verified at the time.'),
    !data.items.length&&note('No closings on this date.'),
    ...data.items.map(c=>{
      const r=c.reconciliation
      return fold('Closing '+labelId(c.id)+' · '+localStamp(c.closed_at),
        note('Opening · '+localStamp(c.opened_at)),row('Opening cash',pesos(c.opening)),row('Recorded sales',r.sales),
        ...Object.entries(methods).map(([m,label])=>box(bold(label),row('Expected',pesos(r.expected[m])),
          row('Verified',pesos(r.counted[m])),row('Difference',pesos(r.difference[m])),
          r.explanations?.[m]&&note(r.explanations[m].note))),
        ...(r.checks||[]).map(check=>box(row(methods[check.method],pesos(check.expected)),
          note('At closing · '+pesos(check.verified)),h(Ticket,{ui,id:check.sale}))),
        ask(ui,'closing',c.id))
    }))
}

function PurchaseNote({ui,n,data}){
  const supplier=data.suppliers.find(s=>s.id===n.supplier_id)
  const payments=data.payments.filter(p=>p.note_id===n.id)
  return fold(n.reference+' · '+pesos(n.balance)+' due',row(bold(supplier?.name),note(n.issued)),
    n.opening&&note('Opening balance without stock receipt'),
    n.document_id&&h(Original,{ui,purpose:'purchase',id:n.document_id}),
    ...data.lines.filter(l=>l.note_id===n.id).map(l=>row(l.name,
      note(qty(l.pieces??l.received_grams,{saleUnit:l.pieces?'piece':'kg'})),bold(pesos(l.cost)))),
    row('Total',pesos(n.total)),row('Paid',pesos(n.total-n.balance)),row('Balance',bold(pesos(n.balance))),
    ...payments.map(p=>box(row(bold(p.reference),pesos(p.amount)),note(methods[p.method]+' · '+localStamp(p.paid_at)))),
    n.balance>0&&h(PaySupplier,{ui,n}),ask(ui,'invoice',n.id))
}

function pagePicker(count,current,show,busy){
  return wrap(...Array.from({length:count},(_,i)=>button('Page '+(i+1),()=>show(i+1),'',busy||current===i+1)))
}
function ArchivedTickets({ui}){
  const [items,set]=useState()
  const [busy,spin]=useState(false)
  async function load(){
    if(!ui.admin||!ui.current()||busy)return
    spin(true)
    try{
      const {documents}=await ui.ctx.rest('/documents')
      if(ui.current())set(documents.filter(d=>d.purpose==='archive'&&d.state==='open'&&uuid(d.id)))
    }catch{set(null)}finally{spin(false)}
  }
  return fold('Receipts archived without payment',note('This search is separate from sales. It covers the 100 most recent documents across all dates.'),
    button('Check recent archives',load,'',busy),items===null&&warn('Could not verify the archive.'),
    items?.length===0&&note('No archived receipts in this selection.'),
    ...(items||[]).map(d=>box(row(bold(labelId(d.id)),d.ticketDate||'No date'),h(Original,{ui,id:d.id,purpose:'archive',version:d.version,key:d.id}))))
}
function Original({ui,id,purpose,version}){
  const [image,display]=useState()
  const [busy,set]=useState(false)
  const [error,fail]=useState(false)
  async function open(slot=1){
    if(busy||!ui.current())return
    set(true)
    fail(false)
    try{
      const doc=await ui.ctx.rest('/documents/'+id+'?slot='+slot)
      if(doc.id!==id||doc.purpose!==purpose||(version&&doc.version!==version)||
          !accepted.includes(doc.mime)||typeof doc.data!=='string'||doc.data.length>maxBytes*4/3+4)throw Error()
      if(ui.current())display(doc)
    }catch{fail(true)}finally{set(false)}
  }
  return stack(button(image?'Hide original':'View original',()=>image?display(null):open(),'',busy),
    image?.pageCount>1&&pagePicker(image.pageCount,image.slot,open,busy),
    image&&h('img',{alt:paperNames[purpose],src:'data:'+image.mime+';base64,'+image.data,style:{width:'100%',height:'auto'}}),
    error&&warn('Could not retrieve the authorized original for this record.'))
}

// Only fixed labels, product names, business dates, opaque IDs and numerical amounts are exported.
// Quote embedded delimiters. Text also gets a leading apostrophe before a potential spreadsheet formula.
function csvField(value){
  let s=String(value??'').replace(/[\p{Cc}\p{Cf}]+/gu,' ')
  if(typeof value==='string'&&/^\s*[=+\-@＝＋－＠]/u.test(s))s="'"+s
  return '"'+s.replaceAll('"','""')+'"'
}
function salesCsv(data){
  const rows=[['From','To','Shift','Sale','Product','Grams','Pieces','Unit price MXN','Amount MXN']]
  const days=new Map(data.tickets.map(t=>[t.id,t.day]))
  for(const l of data.lines)rows.push([data.from,data.to,days.get(l.sale),l.sale,l.name,l.grams,l.pieces,
    (l.price/100).toFixed(2),(l.amount/100).toFixed(2)])
  return '\uFEFF'+rows.map(r=>r.map(csvField).join(',')).join('\r\n')+'\r\n'
}
function downloadFile(name,text,type){
  const link=document.createElement('a')
  const url=URL.createObjectURL(new Blob([text],{type}))
  link.href=url
  link.download=name
  link.click()
  setTimeout(()=>URL.revokeObjectURL(url),10000)
}
function AdditionalCost({ui,lot}){
  const [version]=useState(lot.costVersion)
  const [f,put]=useForm({price:decimalText(lot.additionalCost),reason:''})
  const amount=units(f.price)
  const stale=version!==lot.costVersion
  return fold('Record cost · '+lot.reference,
    note('Enter the lot\'s total additional costs. This replaces any existing amount and leaves register balances unchanged.'),
    lot.costReason&&note('Last reason · '+lot.costReason),
    stale&&warn('The cost changed. Refresh the report.'),
    decimal('Total additional cost',f.price,put('price')),field('Reason for cost',f.reason,put('reason'),{maxLength:180}),
    primary('Review lot cost',()=>ui.prepare('channel.cost',{lot:lot.lot,amount,reason:f.reason.trim()},version?{cost:version}:{}),
      stale||amount===null||f.reason.trim().length<5))
}
function Report({ui,data}){
  const [error,fail]=useState(false)
  function download(){
    if(!ui.admin||!ui.current())return
    try{
      downloadFile('line-items-'+data.from+'-'+data.to+'.csv',salesCsv(data),'text/csv;charset=utf-8')
    }catch{fail(true)}
  }
  return stack(title('Business summary'),note(data.from+' — '+data.to),
    data.product&&note('Sales and payment totals include entire receipts with a match. Weight and piece totals only include matching lines.'),
    grid(stat('Net sales',pesos(data.total)),stat('Settings',pesos(data.adjustment)),stat('Current line items',pesos(data.lineTotal)),
      stat('Weight',qty(data.grams,{})),stat('Pieces',data.pieces),stat('Current debt',pesos(data.currentDebt)),stat('Debt at cutoff',pesos(data.historicalDebt))),
    ui.admin&&stack(note('The CSV includes current line items in these results. Store it privately.'),
      button('Download line items as CSV',download,'',!data.lines.length),error&&warn('Could not start the download.')),
    fold('Payments by method',...Object.entries(methods).map(([m,label])=>box(row(bold(label),pesos(data.payments[m].actual)),
      row('Allocated',pesos(data.payments[m].nominal)),row('Difference',pesos(data.payments[m].delta))))),
    fold('Sales in period · '+data.tickets.length,...data.tickets.map(t=>box(
      row(t.day+' · '+labelId(t.id),t.voided?'Voided':pesos(t.total)),h(Ticket,{ui,id:t.id})))),
    fold('Cost recovery by lot · '+data.channels.length,
      note('Shows purchases by weight for this period and cumulative cost recovery. Gross profit requires a reconciled balance and documented additional costs.'),
      ...data.channels.map(r=>box(row(bold(r.name),r.reference),row('Initial cost',pesos(r.cost)),
        row('Additional cost',pesos(r.additionalCost)),row('Recovered',pesos(r.recovered)),
        row('Outstanding',pesos(r.remainingCost)),row('Gross profit',pesos(r.grossProfit)),
        r.pending&&note('Awaiting reconciliation'),...r.byRevenue.map(p=>row(p.name,qty(p.grams,{}),pesos(p.amount))),
        ui.admin&&h(AdditionalCost,{ui,lot:r,key:r.lot})))))
}

function Routines({ui,r,reports}){
  const [version]=useState(r.version)
  const [f,put]=useForm({enabled:r.settings.enabled,time:r.settings.time})
  const [entries,set]=useState(()=>r.settings.minimums.map(rule=>({...rule,key:randomUuid(),
    quantity:String(rule.minimum/(rule.unit==='kg'?1000:1))})))
  const stale=version!==r.version
  const inv=ui.data.inventory
  const sources=inv.sources
  const products=ui.data.checkout.products.filter(p=>p.active&&piece(p))
  const minimums=entries.map(({unit,itemId,locationId,quantity})=>({unit,itemId,locationId,minimum:units(quantity,unit==='kg'?3:0)}))
  const duplicated=new Set(minimums.map(m=>[m.unit,m.itemId,m.locationId].join('/'))).size!==minimums.length
  const valid=!stale&&!duplicated&&/^([01]\d|2[0-3]):[0-5]\d$/.test(f.time)&&minimums.every(m=>m.minimum>0&&
    inv.locations.some(x=>x.id===m.locationId)&&(m.unit==='piece'?products:sources).some(x=>x.id===m.itemId))
  function update(key,field){
    return value=>set(old=>old.map(x=>x.key===key?{...x,[field]:value,...(field==='unit'?{itemId:'',quantity:''}:{})}:x))
  }
  return stack(box(row(bold('Daily routine'),note(r.settings.enabled?(r.due?'Awaiting review':'Active · '+r.settings.time):'Paused')),
    note(r.day+' · Central Mexico time'),
    r.due?grid(stat('Open shifts',r.openDays),stat('Pending orders',r.pendingOrders),stat('Payments to verify',r.unverified)):
      note(r.settings.enabled?'The summary will appear at the scheduled time.':'Enable the routine to view the daily summary.'),
    r.due&&!r.restock.length&&note(r.settings.minimums.length?'No outstanding minimums.':'Set minimums to track replenishment.'),
    ...r.restock.map(x=>stack(row(bold(x.name),x.location),
      row('Available',qty(x.available,{saleUnit:x.unit})),row('Minimum',qty(x.minimum,{saleUnit:x.unit})),
      x.forecast!=null&&note('Estimated stock coverage of '+x.forecast.coverageDays+(x.forecast.coverageDays===1?' day':' days')+
        '. Sales totaled '+qty(x.forecast.sold,{saleUnit:x.unit})+' in '+x.forecast.days+' days, from '+x.forecast.from+' to '+x.forecast.to+
        '. Assumes steady demand without seasonal changes. No orders are placed.'),
      x.available==null&&warn('Check stock before reordering.')))),
    reports.length>0&&fold('Recent summaries',...reports.map(({day,summary:s,createdAt,version})=>box(
      row(bold(day),note('Revision '+version)),note(localStamp(createdAt)),
      row('Open shifts',s.openDays),row('Pending orders',s.pendingOrders),row('Payments to verify',s.unverified),
      row('Suggested restocking',s.restock),s.lastClose&&stack(bold('Last closing · '+localStamp(s.lastClose.closed_at)),
        ...Object.entries(methods).map(([k,label])=>row('Difference · '+label,pesos(s.lastClose.difference?.[k]))),
        button('View closings',()=>ui.selectQuery('closures')))))),
    fold('Set up routine',note('View alerts here. No external messages or purchases will be made.'),
      toggle('Enable daily routine',f.enabled,put('enabled')),field('Local time',f.time,put('time'),{type:'time',step:60}),
      ...entries.map((x,i)=>h('div',{key:x.key,className:'hc-box'},
        row(bold('Minimum '+(i+1)),button('Remove minimum',()=>set(entries.filter(e=>e.key!==x.key)),'text')),
        pick('Tracking unit',x.unit,{kg:'Kilograms',piece:'Pieces'},update(x.key,'unit')),
        pick(x.unit==='kg'?'Source to track':'Product to track',x.itemId,items(x.unit==='kg'?sources:products),update(x.key,'itemId')),
        pick('Location to track',x.locationId,items(inv.locations),update(x.key,'locationId')),
        decimal(x.unit==='kg'?'Minimum in kg':'Minimum in pieces',x.quantity,update(x.key,'quantity')),
        !minimums[i].minimum&&x.quantity&&warn(x.unit==='kg'?'Enter a positive weight in kg with up to three decimal places.':'Enter a positive whole number of pieces.'))),
      button('Add minimum',()=>set([...entries,{key:randomUuid(),unit:'kg',itemId:'',locationId:'',quantity:''}]),'',entries.length>=100),
      duplicated&&warn('An item appears twice at the same location.'),
      stale&&stack(warn('Another session changed the routine. Reload it before saving.'),button('Load current routine',ui.reset)),
      primary('Review routine',()=>ui.prepare('routine.save',{enabled:f.enabled,time:f.time,minimums},{routine:version}),!valid)))
}

function Personal({ui}){
  const {preferences,checkout}=ui.data
  const [f,put]=useForm(()=>ui.data.profile.historical&&!Object.hasOwn(historicalDestinations,preferences.initialView)?
    {...preferences,initialView:'products'}:preferences)
  const [search,filter]=useState('')
  const stale=f.version!==preferences.version
  const matches=checkout.products.filter(p=>p.active&&norm(p.name).includes(norm(search))).slice(0,20)
  function save(){
    const {version,...payload}=f
    ui.prepare('preferences.save',{...payload,agentName:f.agentName.trim()},{preferences:version})
  }
  return stack(title('My profile'),note('This changes only your preferences for this business. Language and voice guide the assistant.'),
    field('Assistant name',f.agentName,put('agentName'),{maxLength:60}),
    grid(pick('Response language',f.language,{en:'English',es:'Spanish'},put('language')),
      pick('Personal style',f.tone,tones,put('tone'))),
    toggle('Use voice when available',f.voice,put('voice')),
    toggle('Show personal alerts',f.alerts,put('alerts')),
    pick('Start view',f.initialView,ui.data.profile.historical?historicalDestinations:destinations,put('initialView')),
    pick('Panel spacing',f.density,{normal:'Normal',compact:'Compact'},put('density')),
    fold('Favorites · '+f.favorites.length,field('Filter favorites',search,filter,{type:'search'}),
      ...matches.map(p=>toggle(p.name,f.favorites.includes(p.id),v=>put('favorites')(toggleChoice(f.favorites,p.id,v)))),
      f.favorites.length>50&&warn('Choose up to 50 favorites.')),
    stale&&stack(warn('The profile changed on another device.'),button('Load current version',ui.reset)),
    primary('Review preferences',save,stale||!f.agentName.trim()||f.favorites.length>50))
}
function SetupHistory({ui}){
  const [state,set]=useState({})
  async function load(before){
    if(!ui.current())return
    set(old=>({...old,busy:true}))
    try{
      const data=await ui.ctx.rest('/query/onboarding'+(before?'?before='+before:''))
      if(ui.current())set(old=>({history:[...(before?old.history:[]),...data.history],next:data.next}))
    }catch{if(ui.current())set({error:true})}
  }
  return fold('Setup revisions',
    ...ui.data.onboarding.steps.map(s=>row(setupLabels[s.step],note(stepsStatus[s.status]+' · v'+s.version+
      (s.source?' · '+setupSources[s.source]:'')))),
    button('View previous changes',()=>load(null),'',state.busy),state.error&&warn('History unavailable.'),
    state.history?.length===0&&note('No saved revisions yet.'),
    ...(state.history||[]).map(r=>fold('Revision '+r.version+' · '+localStamp(r.updatedAt),
      note(setupSources[r.source]+' · '+(ui.data.userId===r.actor?'You':labelId(r.actor))),
      ...Object.entries(r.checkpoint.answers).map(([k,v])=>detail(ui,k,v)))),
    state.next&&button('View more revisions',()=>load(state.next),'',state.busy))
}

function StockPreview({ui,p}){
  const [value,set]=useState(piece(p)?'1':'0.250')
  const q=quotation([{id:p.id,count:value}],ui.data.checkout)
  return box(row(p.name,pesos(p.price)),decimal(piece(p)?'Simulate pieces':'Simulate weight in kg',value,set),
    q.valid?stack(row('Simulated sale',pesos(q.total)),row('Resulting balance',qty(q.lines[0].after,p))):warn(q.lines[0].error),
    note('This simulation leaves stock unchanged.'))
}

// The rehearsal owns only component state and never receives a service or storage handle.
function Practice({form,products,selection,finish}){
  // Freeze the price list for this rehearsal only. Never reference real lots or submit commands.
  const [catalog]=useState(()=>products.filter(p=>Number(p.price)>0))
  const [f,put,set]=useForm({id:catalog.find(p=>p.id===selection)?.id||catalog[0]?.id||'',
    name:'',unit:form.units==='piece'?'piece':'kg',price:'',count:'1',cash:'',card:'',transfer:'',received:'',counted:''})
  const [step,next]=useState(0)
  const selected=catalog.find(p=>p.id===f.id)
  const p={...selected||{id:'item',name:f.name.trim(),saleUnit:f.unit,price:units(f.price)},active:true,sources:['practice']}
  const lot=piece(p)?{pieces:10}:{grams:10000}
  const q=quotation([{id:p.id,count:f.count}],{products:[p],stock:[{...lot,source:'practice',condition:'ambient'}]})
  const pay=payment(f,q.total)
  const cash=form.payments.includes('cash')
  const closing=(cash?50000:0)+(pay.payload?.cash||0)
  function assign(m){
    set(old=>({...old,cash:'',card:'',transfer:'',[m]:decimalText(q.total),received:m==='cash'?decimalText(q.total):''}))
  }
  return stack(block('kicker','Practice · '+(form.sectorLabel||sectors[form.sector])),title(form.name||'Your business'),
    note('Stock and payments are simulated. No sales are saved or inventory changed.'),
    step===0&&stack(catalog.length>0&&pick('Practice product',f.id,items(catalog,'Customize example'),put('id')),
      selected?row(p.name,pesos(p.price)+(piece(p)?' / piece':' / kg')):
        stack(field('Sample name',f.name,put('name')),
          form.units==='mixed'&&pick('Sample unit',f.unit,{piece:'Piece',kg:'kg'},put('unit')),
          decimal('Sample price',f.price,put('price'))),
      row('Simulated balance',qty(lot.pieces??lot.grams,p)),
      decimal(piece(p)?'Practice quantity in pieces':'Practice weight in kg',f.count,put('count')),
      p.name&&warn(q.lines[0].error),row('Practice total',bold(pesos(q.total))),
      primary('Practice payment',()=>{if(form.payments.length===1)assign(form.payments[0]);next(1)},!q.valid||!p.name)),
    step===1&&stack(row(p.name,pesos(q.total)),cash&&note('Practice opening cash · '+pesos(50000)),
      ...form.payments.map(m=>row(decimal(methods[m]+' (practice)',f[m],put(m)),
        button('Pay in full by '+methods[m].toLowerCase(),()=>assign(m),'text'))),
      units(f.cash)>0&&decimal('Practice cash received',f.received,put('received')),warn(pay.error),
      pay.change>0&&row('Change',pesos(pay.change)),
      primary('Record practice sale',()=>next(2),!!pay.error),button('Edit line items',()=>next(0))),
    step===2&&stack(bold('Practice receipt'),row('Sale',pesos(q.total)),row(p.name,bold(qty(q.lines[0].after,p))),
      ...form.payments.map(m=>row(methods[m],pesos(pay.payload[m]))),
      cash&&stack(note('Add the cash from the sale to the opening amount of '+pesos(50000)+'. Subtract any change from the cash received.'),
        decimal('Cash at practice close',f.counted,put('counted')),
        units(f.counted)!=null&&row('Difference',pesos(units(f.counted)-closing))),
      primary('Finish practice',()=>next(3),cash&&units(f.counted)!==closing)),
    step===3&&stack(title('Practice closing verified'),cash&&row('Cash',pesos(closing)),
      (pay.payload.transfer+pay.payload.card)>0&&note('Verify digital payments before marking them as confirmed.'),
      primary('Return to setup',()=>finish(true))),
    step!==3&&button('Exit practice',()=>finish(false),'text'))
}

function Ledger({ui,p}){
  const [ledger,show]=useState(null)
  const [busy,set]=useState(false)
  async function load(cursor){
    set(true)
    try{
      const result=await ui.ctx.rest('/query/inventory?list=entries&source='+p.sources[0]+(cursor?'&cursor='+encodeURIComponent(cursor):''))
      if(ui.current())show(prev=>({entries:[...(cursor?prev.entries:[]),...result.entries],next:result.pages.entries}))
    }catch{if(ui.current())show({error:true})}
    finally{set(false)}
  }
  return fold('Stock movements by source',
    note('Includes all items that share this stock.'),
    button('View movements',()=>load(null),'',busy),ledger?.error&&warn('Refresh movements.'),
    ...(ledger?.entries||[]).map(e=>stack(row(e.lotReference,bold(qty(e.deltaGrams,p))),note(localStamp(e.recordedAt)+' · '+e.reason))),
    ledger?.entries?.length===0&&note('No recorded movements.'),
    ledger?.next&&button('View more movements',()=>load(ledger.next),'',busy))
}

// The selected file stays in this component and the authenticated local importer.
// Changing agent, closing the view or cancelling stops dispatch after the current batch.
function CatalogImport({ui}) {
  return h(FileImport,{ui,stock:false})
}
function StockImport({ui}) {
  return h(FileImport,{ui,stock:true,key:ui.data.profile.historical?'history':'current'})
}
function FileImport({ui,stock}) {
  const historical=ui.data.profile.historical===true
  const header=stock?'source,group,kilograms,pieces,date,condition,location,reference':'name,group,unit,price,active,alias,source'
  function template(){
    try{
      downloadFile(stock?'stock.csv':'catalog.csv','\ufeff'+header+'\r\n','text/csv;charset=utf-8')
    }catch{setProblem('Could not download the template. Copy the headers from the guide into the first row.') }
  }
  const [preview,setPreview]=useState(null)
  const [notice,setNotice]=useState('')
  const [problem,setProblem]=useState('')
  const [busy,setBusy]=useState(false)
  const [page,setPage]=useState(0)
  const [filter,filterBy]=useState('all')
  const [progress,setProgress]=useState(null)
  const source=useRef(null), job=useRef(null)
  const current=key=>key===job.current && ui.current()
  useEffect(()=>()=>{job.current=null;source.current=null},[])
  if(!ui.admin)return null
  const call=(action,data)=>ui.ctx.rest('/catalog-import',{method:'POST',body:{action:stock?'stock-'+action:action,data},timeoutMs:120000})
  async function readFile(file){
    if(!file||job.current||!ui.current())return
    const key=job.current={}
    setBusy(true);setProblem('');setNotice('Reading the file on this device…')
    setPreview(null);setProgress(null);setPage(0);filterBy('all');source.current=null
    try{
      if(!/\.(csv|xlsx)$/i.test(file.name)||!file.size||file.size>2*1024*1024){
        setProblem('Choose a CSV or XLSX file containing data, up to 2 MB.');return
      }
      const bytes=new Uint8Array(await file.arrayBuffer())
      if(!current(key))return
      let raw=''
      for(let i=0;i<bytes.length;i+=16384)raw+=String.fromCharCode(...bytes.subarray(i,i+16384))
      const data={...(stock?{historical}:{}),name:file.name,base64:btoa(raw)}
      const result=await call('preview',data)
      if(!current(key))return
      if(!result?.ok){setProblem(result?.message||'Check the file format.');return}
      if(!result.digest||!Array.isArray(result.rows)||!result.summary)throw Error()
      source.current={...data,digest:result.digest}
      setPreview(result)
      if(result.summary.conflicts)filterBy('conflict')
    }catch{
      if(current(key))setProblem('Could not read the list. Check the store connection and select the file again.')
    }finally{
      if(current(key)){setBusy(false);setNotice('');job.current=null}
    }
  }
  function stop(){
    if(job.current)job.current.stop=true
    setNotice('Pausing after the current batch…')
  }
  async function apply(){
    if(!ui.current()||job.current||!source.current||!preview||preview.summary.conflicts)return
    const key=job.current={}
    setBusy(true);setProblem('');setProgress({});setNotice(stock?'Importing stock…':'Importing catalog…')
    try{
      while(current(key)&&!key.stop){
        const r=await call('apply',source.current)
        if(!current(key))return
        if(!r?.ok){
          setProblem(r?.message||'Review the list before continuing.');setNotice('')
          setPreview(null);source.current=null;ui.reload();return
        }
        if(r.done){
          setNotice(stock?(historical?'Historical stock imported for practice. The register remains disabled.':'Stock imported. Review balances and prices before selling.'):'Catalog imported. Review prices, stock sources and opening counts before selling.')
          setPreview(null);source.current=null;ui.reload();return
        }
        setProgress({remaining:r.remaining})
        const delay=Math.max(1,Math.min(120,Math.ceil(Number(r.retryAfter)||1)))
        for(let wait=delay;wait>0&&!key.stop&&current(key);wait--){
          setNotice('Resuming automatically in '+wait+' s. Keep the panel open.')
          await new Promise(resolve=>setTimeout(resolve,1000))
        }
      }
      if(current(key)){setNotice('Import paused. Saved rows have been kept.');ui.reload()}
    }catch{
      if(current(key)){setProblem('Import interrupted. Select the same file to review saved rows and resume.');setNotice('')}
    }finally{
      if(current(key)){setBusy(false);setProgress(null);job.current=null}
    }
  }
  const stats=preview?.summary
  const rows=preview?.rows.filter(r=>filter==='all'||(filter==='conflict'?r.status==='conflict':
    stock?r.condition==='unknown':r.kind==='product'&&r.active&&(r.price==null||r.unit==='kg'&&!r.source)))||[]
  const begin=page*8
  return box(
    bold(stock?'Import stock':'Import catalog'),
    stock?note(historical?'Historical practice only. Keep the snapshot date and any unverified conditions.':'Use only verified current stock. For an older snapshot, enable historical practice in settings before uploading.'):
    note('Choose an Excel workbook or CSV. Review happens here without sending the file to chat or changing stock.'),
    h('label',{onDragOver:e=>e.preventDefault(),onDrop:e=>{e.preventDefault();e.stopPropagation();readFile(e.dataTransfer.files[0])}},
      'Drop a file here or choose one',
      h('input',{type:'file',accept:'.csv,.xlsx',disabled:busy,'aria-label':stock?'Stock file':'Catalog file',
        onChange:e=>{const f=e.target.files[0];e.target.value='';readFile(f)}})),
    button(stock?'Download stock template':'Download catalog template',template,'text'),
    stock?fold('How to prepare your stock file',
      note('Use the first Excel sheet or a CSV up to 2 MB and 2,000 rows. Use one row per lot and one opening date per source.'),
      h('code',{style:{whiteSpace:'normal',overflowWrap:'anywhere'}},header),
      note('For kilograms, use the catalog stock source. For pieces, use the product name. Include the group for duplicate names. Fill in just one quantity column.'),
      note('Use YYYY-MM-DD for the date. Include condition (ambient, fresh, chilled or frozen), location and reference. Keep one reference per product sold by the piece and a separate one per bulk lot.'),
      note('Weight example · Grains,,12.350,,2026-04-15,ambient,Warehouse,A-01'),
      note('Piece example · Pencil,Stationery,,24,2026-04-15,ambient,Counter,B-01'),
      note('Include all lots from the same source in one file. After recording opening stock, use Movements to record differences.')):
    fold('How to prepare your list',
      note('Use the first sheet, up to 2 MB and 2,000 rows. Use one row per product and these headers in the first row.'),
      h('code',{style:{whiteSpace:'normal',overflowWrap:'anywhere'}},header),
      note('Use kg or piece for the unit, prices in pesos and yes or no for active status. Separate aliases with |. Use the same source for products sold by weight that share stock. Leave unknown prices blank.')),
    notice&&h('p',{role:'status'},notice),warn(problem),
    progress&&stack(progress.remaining!=null&&note('Pending operations · '+progress.remaining),
      button('Pause import',stop)),
    stats&&!busy&&stack(
      bold(source.current?.name),
      grid(stat('Rows',stats.total),stat('To import',stats.create),stat('Already present',stats.existing),stat('Conflicts',stats.conflicts)),
      stock?grid(stat('Kilograms',(Number(stats.grams)/1000).toFixed(3)),stat('Pieces',stats.pieces),stat('Sources',stats.sources),stat('Condition unknown',stats.unknown)):
      note('Groups · '+stats.groups+'   Sources · '+stats.sources+'   Inactive · '+stats.inactive),
      !stock&&note('Missing price · '+stats.missingPrice+'   No explicit link · '+stats.missingSource),
      pick(stock?'Review stock':'Review rows',filter,{all:'All',conflict:'Conflicts',missing:'Missing data'},v=>{filterBy(v);setPage(0)}),
      ...rows.slice(begin,begin+8).map(r=>h('div',{key:r.row,className:'hc-soft'},
        bold(r.row+' · '+(r.name||r.group||r.source||'Review')),
        stock?note([r.grams!=null?(Number(r.grams)/1000).toFixed(3)+' kg':r.pieces!=null?r.pieces+' pieces':'',r.reference,r.location,conditions[r.condition]||'Condition pending',r.date].filter(Boolean).join(' · ')):
        r.kind==='product'&&note([r.group,r.unit==='piece'?'Piece':'kg',r.price==null?'No price':pesos(Math.round(r.price*100)),r.active?'Active':'Inactive',r.source].filter(Boolean).join(' · ')),
        note(r.issue||({create:'New',existing:'Already present',conflict:'Review'}[r.status])))),
      rows.length===0&&note('No rows in this selection.'),
      rows.length>8&&row(button('Previous',()=>setPage(page-1),'',!page),note((page+1)+' of '+Math.ceil(rows.length/8)),
        button('Next',()=>setPage(page+1),'',begin+8>=rows.length)),
      stats.conflicts?warn('Correct conflicting rows and select the file again. Changes cannot be saved while conflicts remain.'):
        note('Only missing data is imported. If you leave during import, select the same list again to continue.'),
      stock&&!stats.conflicts&&!!stats.create&&note(historical?'Confirming saves this snapshot only in the practice store.':'Confirm only if these quantities reflect your business\'s opening count.'),
      wrap(primary(stock?'Confirm stock':'Confirm import',apply,!!stats.conflicts||!stats.create),
        button('Discard list',()=>{source.current=null;setPreview(null);setNotice('');setProblem('')},'text'))))
}
