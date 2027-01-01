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
// Static phrases only. Never translate a record, a wire identifier or arbitrary rendered text.
// The installer ships this file by itself, so catalogs live in the module.
const languageKey='panel-language'
const panelLocales={
  en:{name:'English',locale:'en-US'},
  es:{name:'Español',locale:'es-MX',messages:spanishMessages()}
}
const languageOptions=Object.fromEntries(Object.entries(panelLocales).map(([code,item])=>[code,item.name]))
let panelLanguage
function readLanguage(storage) {
  try {
    const code=storage.get(languageKey,'en')
    if(typeof code==='string'&&Object.hasOwn(panelLocales,code))return code
  } catch { /* Storage may be unavailable in a private session. */ }
  return 'en'
}
const uiLanguage=()=>panelLocales[panelLanguage?.get()??'en']
const uiLocale=()=>uiLanguage().locale
function tr(english) {
  const messages=uiLanguage().messages
  return messages&&Object.hasOwn(messages,english)?messages[english]:english
}
// These tables are defined before registration. Resolve their labels at render time.
function localizedLabels(table) {
  for(const [key,value] of Object.entries(table)){
    if(typeof value==='string')Object.defineProperty(table,key,{enumerable:true,get:()=>tr(value)})
    else if(value&&typeof value==='object')localizedLabels(value)
  }
  return table
}

const methods = localizedLabels({cash:'Cash', card:'Card', transfer:'Bank transfer'})
const sectors = localizedLabels({cafe:'Coffee and bulk goods', carniceria:'Butcher shop', tienda:'Retail store'})
const protocol = 1 // packages/contracts/comercio.json
function policyChange(profile,sector) {
  if((profile.sector==='carniceria')===(sector==='carniceria'))return null
  return warn(tr('Changing the business type changes how stock is deducted. ')+
    (sector==='carniceria'?tr('Cutting rules and separate stock balances will apply.'):
      tr('Each bulk product will need an explicit stock source.'))+
    tr(' Review the links in Products before selling.'))
}
const conditions = localizedLabels({ambient:'Room temperature', fresh:'Fresh', chilled:'Chilled', frozen:'Frozen'})
const money = new Intl.NumberFormat('en-US', {style:'currency',currency:'MXN',currencyDisplay:'narrowSymbol'})
const pesos = n => n == null ? tr('Unverified') : money.format(Number(n)/100)
const labelId = v => String(v).slice(0,8).toUpperCase()
const uuid = v => typeof v === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(v)
const norm = s => s.normalize('NFD').replace(/\p{M}/gu,'').trim().toLowerCase()
const piece = p => p.saleUnit === 'piece'
const qty = (n,p) => n == null ? tr('Not counted') : piece(p) ? n+tr(' pcs') : (n/1000).toFixed(3)+' kg'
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
    if (!product) return {error:tr('Select an active product.')}
    const count = units(row.count, piece(product) ? 0 : 3)
    const price = row.approved ?? product.price
    const source = product.sources[0]
    const stock = remaining(product, state)
    const before = stock == null ? null : stock-(used.get(source) ?? 0)
    const exact = count * price
    const amount = piece(product) ? exact : Math.floor((exact+500)/1000)
    const error = !count ? (piece(product) ? tr('Enter a whole number of items.') : tr('Enter the weight in kg with up to three decimal places.'))
      : !price ? tr('Price missing.') : row.printed && row.printed !== price ? tr('Price approval required.')
      : before == null ? tr('Check the stock level and source.') : count > before ? tr('Insufficient stock.')
      : !Number.isSafeInteger(exact) || !amount || amount > 1e9 ? tr('Check the amount.') : null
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
  if (Object.values(pay).includes(null)) return {error:tr('Use up to two decimal places.')}
  const missing = total-cash-card-transfer
  if (missing) return {error:(missing>0?tr('Still to allocate '):tr('Overpaid by '))+pesos(Math.abs(missing))}
  const received = cash ? units(fields.received) : 0
  const netCash = cash && fields.netCash ? units(fields.netCash) : cash
  const netCard = card && fields.netCard ? units(fields.netCard) : card
  if ((cash && !netCash) || (card && !netCard)) return {error:tr('Check the actual amount.')}
  if (received == null || received < netCash) return {error:tr('Enter the cash received.')}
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
const ask = (ui,name,ref) => button(tr('Ask Hermes'),()=>ui.ask(name,ref),'text')
const pick = (label,value,choices,onChange) => h('label',null,label,h('select',{'aria-label':label,value,onChange:e=>onChange(e.target.value)},
  Object.entries(choices).map(([v,text])=>h('option',{value:v,key:v},text))))
const items = (list,empty=tr('Select')) => ({'':empty,...Object.fromEntries(list.map(p=>[p.id,p.name]))})
const field = (label,value,onChange,props={}) => h('label',null,label,h('input',{
  value:value??'',maxLength:100,...props,onChange:e=>onChange(e.target.value)}))
const decimal = (label,value,onChange,props) => field(label,value,onChange,{inputMode:'decimal',placeholder:'0.00',...props})
const toggle = (label,value,onChange) => h('label',null,h('input',{type:'checkbox',checked:!!value,onChange:e=>onChange(e.target.checked)}),label)
const stat = (label,value) => block('soft',note(label),bold(value))
function useForm(initial={}) {
  const [data,set] = useState(initial)
  return [data,key=>value=>set(old=>({...old,[key]:value})),set]
}

const setupLabels=localizedLabels(['Business','Products','Operations','Practice'])
const inventoryPolicies=localizedLabels({shared:'Shared stock source',prepared:'Prepared in advance',independent:'Separate stock balances'})
const saleUnits=localizedLabels({mixed:'Weight and pieces',kg:'Weight only',piece:'Pieces only'})
const tones=localizedLabels({breve:'Brief',detallado:'Detailed'})
const destinations=localizedLabels({products:'Products',sale:'Sell',cash:'Register',query:'More'})
const historicalDestinations=localizedLabels({products:'Products',query:'More'})
const toggleChoice=(list,item,enabled)=>enabled?[...list,item]:list.filter(x=>x!==item)
const stepsStatus=localizedLabels({pending:'In progress',suggested:'Suggested',confirmed:'Confirmed',discarded:'Dismissed'})
const setupSources=localizedLabels({desktop:'Desktop',mobile:'Phone',chat:'Chat',template:'Template'})

function Setup({ui}){
  if(!ui.data.preferences||ui.admin&&!ui.data.onboarding)return warn(tr('Update the service to set up this business.'))
  if(!ui.admin)return h(Personal,{ui})
  return stack(h(SetupFlow,{ui}),fold(tr('My preferences'),h(Personal,{ui})),
    h(SetupHistory,{ui}),h(Diagnostics,{ui}))
}
function Diagnostics({ui}){
  const {diagnostics:d,businessId,userId}=ui.data
  return fold(tr('Connection and recovery'),row(tr('Business'),labelId(businessId)),row(tr('Manager'),labelId(userId)),
    row(tr('Service'),tr('Local device · connected')),row(tr('Scanner'),d?.reader?tr('Available'):tr('Enter manually')),
    row(tr('Private images'),d?.media?tr('Available'):tr('Unchecked')),row(tr('Backup'),d?.backup?tr('Verified'):tr('Unverified')),
    d?.backupStatus&&note(tr('Last backup ')+d.backupStatus.ageMinutes+tr(' min ago · ')+(d.backupStatus.secondVolume?
      tr('A second copy was verified when written. Make sure the drive is available.'):tr('No record of a backup on another drive.'))),
    d?.freeBytes!=null&&row(tr('Space for originals'),(d.freeBytes/2**30).toFixed(1)+' GiB'),
    nativeProfile&&ui.admin&&h(NativeCare,{ui}),
    ui.admin&&h(Support,{ui}),
    note(tr('Access is tied to the connected Hermes profile. To switch businesses, use the authorized profile for that business.')),
    note(tr('Before restoring a backup, verify it in an isolated environment and compare balances. Use the separate recovery tool to restore it.')))
}

const careActions=localizedLabels({
  snapshot:['Create local backup','This computer will store a copy. Back up to an external drive as well in case you lose this device.'],
  enable:['Enable encrypted backups','This starts a full backup now and every ten minutes while the service is running. Monitor free disk space.'],
  pause:['Pause backups','Any backup in progress can finish. New transactions will have no automatic backup until you resume.'],
  resume:['Resume backups','The service will reuse your backup drive and key folder. Make sure both are available.'],
  'alerts-on':['Enable alerts','The service will check for pending tasks every 15 minutes, even with this panel closed. Alerts stay on this computer.'],
  'alerts-off':['Pause alerts','Automatic checks will stop. You can still review tasks in the panel.']
})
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
      if(!r.ok)fail(r.message||tr('Check the drive and folder permissions.'))
    }catch{
      if(ui.current()){
        show(null)
        fail(tr('The result could not be confirmed. Check the status before trying again.'))
      }
    }finally{
      lock.current=false
      if(ui.current()){wait(false);choose('')}
    }
  }
  const select=kind=>button(careActions[kind][0],()=>{fail('');choose(kind)},'',busy)
  const state={active:tr('Enabled'),paused:tr('Paused'),off:tr('Not configured')}
  return box(title(tr('Backups and alerts')),
    note(tr('These controls work privately without sending information to the chat.')),
    result&&stack(row(tr('Automatic backups'),state[result.backups]||tr('Unverified')),
      result.backupError&&warn(tr('A backup failed. Check the drive, free space and key folder.')),
      row(tr('Local alerts'),result.alerts?tr('Enabled'):tr('Disabled')),
      result.alertsError&&warn(tr('Could not check alerts. Review the task schedule.'))),
    h('div',{role:'status'},busy?tr('Checking operation…'):result?.ok&&!action&&result.message),
    error&&warn(error),
    result?.ok&&result.notice&&!action&&block('soft',bold(tr('Latest alert')),h('p',{style:{whiteSpace:'pre-wrap'}},result.notice)),
    action?stack(bold(careActions[action][0]),note(careActions[action][1]),
      action==='enable'&&stack(
        note(tr('Use an empty private folder on a different drive from the store. In Finder, select the folder and press ⌥⌘C to copy its path.')),
        field(tr('Encrypted backup folder'),paths.vault,put('vault'),{placeholder:tr('Paste the backup drive path'),autoComplete:'off',spellCheck:false,disabled:busy,maxLength:1024}),
        note(tr('Store the key and receipts on another volume, outside the installation. Keep a secure duplicate off this computer.')),
        field(tr('Key and receipt folder'),paths.keys,put('keys'),{placeholder:tr('Paste the key folder path'),autoComplete:'off',spellCheck:false,disabled:busy,maxLength:1024}),
        !valid&&note(tr('Enter two different full paths starting with /.'))),
      wrap(primary(tr('Confirm · ')+careActions[action][0],()=>run(action),busy||action==='enable'&&!valid),
        button(tr('Cancel'),()=>choose(''),'text',busy))):
    stack(wrap(button(tr('Check status'),()=>run('status'),'',busy),select('snapshot')),
      result?.backups==='off'&&select('enable'),
      result?.backups==='active'&&select('pause'),
      result?.backups==='paused'&&select('resume'),
      !result&&note(tr('Check the status to configure automatic backups and alerts.')),
      typeof result?.alerts==='boolean'&&stack(note(tr('Set up the schedule in More → Pending before enabling alerts.')),
        wrap(select(result.alerts?'alerts-off':'alerts-on'),button(tr('Read latest alert'),()=>run('alerts-read'),'',busy)))))
}

const checkNames=localizedLabels({api:'Service',database:'Database',reader:'Local scanner',media:'Private images',disk:'Free space',
  backup:'Recent backup',secondVolume:'Second drive',delivery:'Alert delivery',sync:'Sync'})
const checkLabels=localizedLabels({ok:'Available',down:'Offline',review:'Needs review',unavailable:'Unavailable',unknown:'No data',
  low:'Low disk space',recent:'Up to date',missing:'No backup',stale:'Out of date',verified:'Verified',at_risk:'At risk',
  unverified:'Unverified',disabled:'Disabled',delayed:'Delayed',failed:'Errors'})
const remedies=localizedLabels({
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
})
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
  return box(title(tr('Support diagnostics')),
    note(tr('Check device status. The support summary excludes names, sales, files and credentials. You choose whether to send it.')),
    button(busy?tr('Checking…'):tr('Check services'),inspect,'',busy),
    report===null&&warn(tr('Could not check status. Check your connection and try again.')),
    report&&stack(...Object.entries(report.checks).map(([key,state])=>row(checkNames[key],bold(checkLabels[state]))),
      report.alerts.length?stack(bold(tr('What to check')),...report.alerts.map(k=>note(remedies[k]))):note(tr('No alerts found.')),
      fold(tr('View support summary'),h('label',null,tr('Status without business data'),h('textarea',{ref:copy,readOnly:true,rows:7,'aria-label':tr('Status without business data'),
        value:JSON.stringify(report,null,2),spellCheck:false})),
        button(tr('Select text'),()=>{copy.current?.focus();copy.current?.select()}))))
}
function HistoricalStock({stock}){
  if(!stock.length)return note(tr('No historical lots yet.'))
  const grams=stock.reduce((n,l)=>n+Number(l.grams??0),0)
  const pieces=stock.reduce((n,l)=>n+Number(l.pieces??0),0)
  const unknown=stock.filter(l=>l.condition==='unknown').length
  return box(bold(tr('Historical inventory')),
    grid(stat(tr('Lots'),stock.length),stat(tr('Recorded weight'),qty(grams,{})),stat(tr('Recorded pieces'),pieces)),
    note(tr('Lots with no documented condition · ')+unknown),
    note(tr('These figures come from the imported snapshot. Sales and register transactions are disabled.')))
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
    block('soft',toggle(tr('Practice with historical inventory'),form.historical,put('historical')),
      note(tr('Select this only to review a past snapshot. Leave it unchecked to sell from current stock.')),
      activating&&warn(tr('Confirming reserves this store for practice. You will need a new store for live operations.')))
  const active=s.products.filter(p=>p.active)
  const products=active.filter(p=>form.units==='mixed'||p.saleUnit===form.units)
  const reason=p=>!Number(p.price)?tr('Add the price'):p.sources.length!==1?tr('Link a stock source'):
    remaining(p,s)>0?'':tr('Confirm the count and condition')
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
    row(block('kicker',tr('Setup · ')+(step+1)+tr(' of 4')),note(tr('Revision ')+initial.onboarding)),
    block('meter',setupLabels.map((_,i)=>h('i',{key:i,className:i<=step?'hc-done':''}))),
    changed&&box(warn(tr('Settings changed in another session. Your edits are still here.')),
      ...Object.keys(form).filter(k=>JSON.stringify(form[k])!==JSON.stringify(o.answers[k])).map(k=>detail(ui,k,o.answers[k])),
      button(tr('Load changes'),ui.reset)),
    step===0&&stack(title(tr('What do you sell each day?')),
      note(tr('Describe it in chat or fill in the form. If you need to stop, save your progress before leaving.')),
      field(tr('Business name'),form.name,put('name'),{placeholder:tr('Name shown on receipts'),maxLength:120}),
      chooseMode,
      pick(tr('Business type'),custom?'other':form.sector,{...sectors,other:tr('Other business type')},v=>{
        setCustom(v==='other')
        set(old=>({...old,sector:v==='other'?'tienda':v,sectorLabel:'',practice:false}))
      }),
      custom&&field(tr('Business type name'),form.sectorLabel,put('sectorLabel'),{placeholder:tr('Hardware store, stationery shop, florist…'),maxLength:80}),
      policyChange(profile,form.sector),
      field(tr('Example sale · optional'),form.example,put('example'),{maxLength:250,placeholder:tr('What you sell, how much and how customers pay')}),
      toggle(tr('Use suggestions for this business type'),form.template,v=>change('template',v)),
      form.template&&block('soft',bold(tr('Sample transaction')),
        form.sector==='cafe'?tr('Do you grind coffee from the same sack or prepare bags in advance?'):
        form.sector==='carniceria'?tr('Do you stock cuts separately or break down larger cuts to order?'):
        tr('Do you sell each item separately or offer several sizes of the same product?'),
        note(tr('Suggestions do not add stock.'))),
      pick(tr('How sales affect stock'),form.policy,inventoryPolicies,v=>change('policy',v)),
      note(form.policy==='prepared'?tr('Record inputs and yield in Production first. Sales deduct the prepared product.'):
        form.policy==='shared'?tr('Link different sizes to the same source in Products to share one stock balance.'):
        tr('Confirm the balance for each stock source separately.')),
      button(tr('Describe a sale in chat'),()=>ui.ask(tr('business setup'),tr('setup · revision ')+initial.onboarding),'text'),
      button(tr('Practice with an example'),()=>train(true),'',!form.payments.length)),
    step===1&&stack(title(tr('Products and stock')),
      pick(tr('Sales units'),form.units,saleUnits,v=>change('units',v)),
      note(tr('Mexican pesos · 1 g precision and whole pieces · Central Mexico time.')),
      chooseMode,
      !activating&&h(CatalogImport,{ui}),
      !activating&&h(StockImport,{ui}),
      historical?h(HistoricalStock,{stock:s.stock}):grid(stat(tr('With price and stock'),ready),stat(tr('Needs review'),missing.length)),
      active.length>products.length&&note((active.length-products.length)+tr(' items use other units. Select Weight and pieces to include them.')),
      products.length?stack(pick(tr('Try a product'),selection,items(products),choose),
        product&&h(StockPreview,{ui,p:product,key:product.id}),
        !historical&&!activating&&missing.length>0&&fold(tr('Tasks by product'),...missing.map(p=>row(p.name,
          button(reason(p),()=>save(false,'pending',p.id),'text',changed))))):
        note(active.length?tr('No products use this unit.'):tr('Import your catalog or open Products to add your first item.')),
      !activating&&note(tr('Opening Products saves your progress. Select an item to edit its price, link stock or enter an opening count.')),
      !activating&&button(tr('Save and open Products'),()=>save(false,'pending',''),'',changed),
      note(tr('Opening counts are separate from purchases and debts. Unit settings guide setup and leave all products available.'))),
    step===2&&stack(title(tr('How you work')),
      pick(tr('Hermes responses'),form.tone,tones,put('tone')),
      toggle(tr('Notify me about pending tasks'),form.alerts,put('alerts')),
      form.alerts&&block('soft',bold(tr('Sample alert')),sample?
        sample.name+' · '+(historical?tr('Historical practice'):reason(sample)||tr('Available'))+(form.tone==='breve'?'':' · '+qty(remaining(sample,s),sample)+' · '+pesos(sample.price)):
        tr('Add a product to ')+form.name+tr(' to start tracking inventory.'),
        note(tr('Sample preview. No messages will be sent.'))),
      bold(tr('Usual payment methods')),...Object.entries(methods).map(([key,name])=>toggle(name,form.payments.includes(key),
        checked=>change('payments',toggleChoice(form.payments,key,checked)))),
      !form.payments.length&&warn(tr('Choose at least one payment method.')),
      note(tr('Administrators verify digital payments. Bank receipts are kept as private evidence.')),
      note(tr('Manage permissions and registers in More. Set personal preferences separately.'))),
    step===3&&stack(title(tr('Review your settings')),
      box(row(tr('Business'),bold(form.name)),row(tr('Business type'),label||sectors[form.sector]),row(tr('Units'),saleUnits[form.units]),
        row(tr('Inventory'),inventoryPolicies[form.policy]),row(tr('Responses'),tones[form.tone]),row(tr('Alerts'),form.alerts?tr('Yes'):'No'),
        row(tr('Methods'),form.payments.map(m=>methods[m]).join(', ')),policyChange(profile,form.sector),
        !historical&&row(tr('With price and stock'),ready),!historical&&row(tr('Needs review'),missing.length),row(tr('Practice'),form.practice?tr('Completed'):tr('Optional'))),
      historical&&h(HistoricalStock,{stock:s.stock}),
      !canFinish&&warn(historical?tr('To finish practice setup, import historical stock for at least one source or one product sold by the piece.'):
        tr('To finish setup, enter at least one item with a price, stock source and verified balance.')),
      button(tr('Review products and stock'),()=>go(1)),
      !historical&&!ui.data.diagnostics?.backup&&note(tr('Verify the backup before going live.')),
      note(tr('You can set up recipes and alerts later. Saving settings leaves the register closed and excludes practice balances.')),
      button(form.practice?tr('Repeat practice'):tr('Practice a sale'),()=>train(true),'',!form.payments.length),
      button(tr('Edit business'),()=>go(0),'text')),
    row(step>0&&button(tr('Back'),()=>go(step-1)),
      activating?primary(tr('Enable historical practice'),()=>save(false),changed||incomplete):
      step===3?primary(historical?tr('Review historical practice'):tr('Review settings'),()=>save(true),changed||incomplete||!form.payments.length||!canFinish):
        primary(tr('Continue'),()=>go(step+1),step===0&&incomplete||step===2&&!form.payments.length)),
    !activating&&button(tr('Save and finish later'),()=>save(false),'text',changed),
    !activating&&o.steps[step]?.status==='suggested'&&button(tr('Dismiss suggestion'),()=>save(false,'discarded'),'',changed))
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
  return stack(field(tr('Product name'),f.name,put('name')),duplicate&&warn(tr('Already exists ')+duplicate.name+tr('. Look up the product before adding another.')),
    pick(tr('Group'),f.group,items(s.groups),put('group')),
    grid(p?stat(tr('Unit'),piece(p)?tr('Piece'):tr('Kilogram')):pick(tr('Unit'),f.unit,{kg:tr('Kilogram'),piece:tr('Piece')},put('unit')),
      decimal(tr('Price per ')+(f.unit==='piece'?tr('piece'):'kg'),f.price,put('price'))),
    field(tr('Other names, separated by commas'),f.aliases,put('aliases')),
    field(tr('Reason'),f.reason,put('reason')),
    version!==p?.version && warn(tr('This record changed. Reopen it before saving.')),
    primary(tr('Review product'),submit,!!duplicate||!f.name.trim()||!f.group||!value||!f.reason?.trim()||version!==p?.version))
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
    const base = {reference:ref,reason:tr('Documented opening count')}
    if (piece(p)) ui.prepare('piece.opening',{...base,date:f.date,productId:p.id,lines:[{...line,pieces:n}]},{product:p.version,profile:ui.data.revision})
    else ui.prepare('inventory.opening',{...base,observedOn:f.date,sourceId:source.id,
      lines:[{...line,id:randomUuid(),reference:ref,grams:String(n)}]},{source:source.version,profile:ui.data.revision})
  }
  return stack(
    !piece(p) && fold(tr('Link stock'),
      pick(tr('Product stock source'),f.source,items(inv.sources),put('source')),
      note(tr('Products linked to the same source share stock.')),
      field(tr('Reason for linking'),f.reason,put('reason')),
      button(tr('Review link'),()=>ui.prepare('product.bind-sources',
        {productId:p.id,sourceIds:[f.source],reason:f.reason.trim()},{binding:p.binding_version}),'',
        !f.source||f.source===p.sources[0]||!f.reason?.trim())),
    !opened && (piece(p)||source) && fold(tr('Opening stock'),
      note(tr('Enter the physical count without recording a purchase or debt.')),
      grid(field(tr('Date'),f.date,put('date'),{type:'date'}),decimal(piece(p)?tr('Pieces counted'):tr('Kilograms counted'),f.count,put('count'))),
      pick(tr('Location'),f.location,items(s.locations),put('location')),
      pick(tr('Condition'),f.condition,{'':tr('Select'),...conditions},put('condition')),
      field(tr('Count reference'),f.ref,put('ref')),
      primary(tr('Review count'),opening,!ref||!f.date||!f.location||!f.condition||n===null)))
}

function favoritesFirst(ui){
  const saved=new Set(ui.data.preferences?.favorites||[])
  return ui.data.checkout.products.filter(p=>p.active).sort((a,b)=>Number(saved.has(b.id))-Number(saved.has(a.id)))
}
function ProductList({ui}) {
  const {checkout:s} = ui.data
  const [f,put] = useForm({groupFilter:'',search:'',selected:ui.focusProduct.current})
  useEffect(()=>{ui.focusProduct.current=''},[])
  const resume=ui.admin&&ui.data.onboarding?.complete===false&&button(tr('Resume setup'),()=>ui.go('setup'))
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
    return stack(row(button(tr('‹ All'),()=>put('selected')(''),'text'),note(p.family)),title(p.name),resume,
      grid(stat(tr('Price per ')+(piece(p)?tr('piece'):'kg'),pesos(p.price)),stat(historical?tr('Historical balance'):tr('Available'),qty(balance(p),p))),
      lots.map(l=>h('div',{className:'hc-soft',key:l.lot+l.location_id},
        row(bold(l.name),qty(l.pieces??l.grams,p)),note([l.location,conditions[l.condition]||tr('Condition pending'),l.reference].filter(Boolean).join(' · ')))),
      !historical&&primary(tr('Add to sale'),()=>ui.add(p),!p.price||!remaining(p,s)||!!s.drafts.find(d=>d.id===ui.cart.draft)?.original.order),
      ask(ui,tr('product'),p.id+tr(' · version ')+p.version),
      !piece(p)&&ui.admin&&p.sources.length===1&&h(Ledger,{ui,p,key:p.sources[0]}),
      fold(tr('Try a sale without saving'),h(StockPreview,{ui,p})),
      ui.admin && h(StockEditor,{ui,product:p,key:p.id}),
      ui.admin && fold(tr('Edit product'),h(ProductEditor,{ui,product:p,key:p.id})))
  }
  return stack(row(title(tr('Products')),note(filtered.length+tr(' of ')+active.length)),
    resume,historical&&h(HistoricalStock,{stock:s.stock}),ui.admin&&h(CatalogImport,{ui}),ui.admin&&h(StockImport,{ui}),
    ui.admin&&!active.length&&box(bold(tr('Set up your first item')),
      note(!s.groups.length?tr('Create a group to organize your catalog.'):!s.locations.length?tr('Add a location for your stock count.'):
        tr('Create a product with a unit and price. To sell by weight, link its stock source and enter the balance first.'))),
    field(tr('Find a product or alias'),f.search,put('search'),{type:'search',placeholder:tr('Enter a name')}),
    pick(tr('Show'),f.groupFilter,items(s.groups,tr('All groups')),put('groupFilter')),
    filtered.map(p=>h('button',{type:'button',key:p.id,className:'hc-item',onClick:()=>put('selected')(p.id)},
      h('span',null,bold(p.name),note((ui.data.preferences?.favorites.includes(p.id)?tr('Favorite · '):'')+p.family)),h('span',null,bold(p.price?pesos(p.price)+' / '+(piece(p)?tr('pc'):'kg'):tr('No price')),
        note(qty(balance(p),p))))),
    !filtered.length && note(active.length?tr('Try another name or group.'):tr('No active products yet.')),
    ui.admin && stack(fold(tr('New product'),h(ProductEditor,{ui})),
      s.groups.length>0&&fold(tr('Rename group'),h(RenameGroup,{ui})),
      button(tr('Review previous catalog'),()=>{ui.selectQuery('candidates');ui.go('query')},'text'),
      ...[['group',tr('Group')],['location',tr('Location')],['source',tr('Stock source')]].map(([kind,name])=>
        fold(tr('Create · ')+name,field(name,f[kind],put(kind)),
          button(tr('Review new record'),()=>ui.prepare(kind+'.create',{id:randomUuid(),name:f[kind].trim()}),'',!f[kind]?.trim())))))
}

function RenameGroup({ui}){
  const groups=ui.data.catalog.groups
  const [f,put,set]=useForm({id:'',name:''})
  const current=groups.find(g=>g.id===f.id)
  const changed=current?.version!==f.version
  const duplicate=groups.some(g=>g.id!==f.id&&norm(g.name)===norm(f.name))
  return stack(pick(tr('Group to edit'),f.id,items(groups),id=>{
    const g=groups.find(g=>g.id===id)
    set({id,name:g?.name||'',version:g?.version})
  }),f.id&&stack(field(tr('New group name'),f.name,put('name'),{maxLength:80}),
    changed&&warn(tr('The group changed. Select it again.')),
    duplicate&&warn(tr('A group with this name already exists.')),
    note(tr('Items in this group will display the new name. Check stock sources if the group identifies a species.')),
    primary(tr('Review group name'),()=>ui.prepare('group.update',{id:f.id,name:f.name.trim()},{group:f.version}),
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
  return fold(tr('Add row for review'),
    note(tr('This device uses the list to identify the source. The file stays local. Only its checksum and the data in the row you review are saved.')),
    h('label',null,tr('Source list · up to 15 MiB'),h('input',{type:'file',disabled:busy,onChange:source})),
    busy&&note(tr('Calculating checksum…')),error&&warn(tr('Could not read the file. Enter its checksum if you have it.')),
    fold(tr('List checksum'),field(tr('File SHA-256'),f.sourceHash,put('sourceHash'),{maxLength:64,disabled:busy})),
    field(tr('List name'),f.sourceLabel,put('sourceLabel'),{maxLength:160}),
    field(tr('Row key'),f.legacyId,put('legacyId'),{maxLength:160}),
    field(tr('Name in list'),f.name,put('name')),
    field(tr('Suggested group'),f.suggestedGroup,put('suggestedGroup'),{maxLength:80}),
    decimal(tr('Previous price per kg · optional'),f.price,put('price')),
    toggle(tr('Item active in list'),f.active,put('active')),
    field(tr('Row notes'),f.notes,put('notes'),{maxLength:500}),
    primary(tr('Review source row'),save,!valid||busy))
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
      priceCentsPerKg:f.unit==='kg'?price:null,priceCentsPerPiece:f.unit==='piece'?price:null,reason:tr('Add from reviewed catalog')}:null
    ui.prepare('catalog.resolve',{candidateId:c.id,action:f.action,productId:link?f.target:null,product},{candidate:c.version})
  }
  return box(row(bold(c.name),note({pending:tr('Needs review'),accepted:tr('Imported'),skipped:tr('Skipped')}[c.status])),
    note(c.sourceLabel+' · '+c.legacyId+' · '+c.suggestedGroup),note(c.notes),
    c.priceCentsPerKg!=null&&row(tr('Previous price per kg'),pesos(c.priceCentsPerKg)),
    !c.active&&warn(tr('This item was inactive in the previous list.')),
    c.status==='pending'&&stack(pick(tr('Action for ')+c.name,f.action,{'':tr('Select'),link:tr('Link and keep current price'),create:tr('Create active product'),skip:tr('Skip row')},put('action')),
      link&&pick(tr('Link to'),f.target,items(products),put('target')),
      creating&&stack(field(tr('Product name'),f.name,put('name')),
        pick(tr('Product group'),f.group,items(groups),put('group')),
        pick(tr('Unit of sale'),f.unit,{kg:tr('Kilogram'),piece:tr('Piece')},unit=>{put('unit')(unit);put('price')('')}),
        decimal(tr('Product price · optional'),f.price,put('price')),
        duplicate&&warn(tr('This product already exists. Consider linking it.')),
        note(tr('This only creates the item. Enter the stock source and opening balance before selling.'))),
      primary(tr('Review decision'),resolve,!valid)))
}

function Opening({ui}) {
  const [amount,setAmount] = useState('')
  const opening = units(amount)
  const {closed:last,registerId,multiple}=ui.data.checkout
  if(multiple&&!registerId)return box(title(tr('No register assigned')),note(tr('Ask an administrator to assign one in More → Registers and team.')))
  return stack(box(title(tr('Start your shift')),note(tr('Count the cash on hand before recording the first sale.')),
    multiple&&note(tr('Register · ')+labelId(registerId)),
    decimal(tr('Opening cash counted'),amount,setAmount),primary(tr('Review opening'),()=>ui.prepare('open',{opening,...(registerId?{registerId}:{})}),opening===null)),
    last && fold(tr('Last close'),...Object.keys(methods).map(m=>row(methods[m],pesos(last.counted[m])))))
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
  if(original.piezas)return note(tr('Add the product and stock in Products using pieces as the unit. Then return to this line and select it.'))
  if(original.candidates.length)return note(tr('Select the matching item from the list to approve it.'))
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
  return block('soft',title(tr('Create product for ')+original.nombre),
    pick(tr('Line item group'),f.group,items(ui.data.catalog.groups),put('group')),
    decimal(tr('Product price per kg'),f.price,put('price')),
    pick(tr('Deduct stock from'),f.source,{...items(openings),
      ...(!d.original.historical&&!d.original.repeated?{new:tr('New source with opening count')}:{})},put('source')),
    create&&stack(note(tr('Count the physical stock before taking payment. This step records the count and creates the product.')),
      decimal(tr('Kilograms before sale'),f.count,put('count')),
      pick(tr('Count location'),f.location||'',items(ui.data.inventory.locations),put('location')),
      pick(tr('Condition at count'),f.condition||'',{'':tr('Select'),...conditions},put('condition')),
      field(tr('Count reference'),f.reference,put('reference'))),
    primary(tr('Review new product'),prepare,!valid))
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
  if (s.day.date!==s.day.today) return box(warn(tr('A previous shift is still open.')),button(tr('View register'),()=>ui.go('cash')))
  if (f.signature) return stack(
    row(title(tr('Take payment')),button(tr('‹ Edit receipt'),()=>reset({}),'text')),
    box(...q.lines.map(l=>row(l.product?.name||tr('No product'),pesos(l.amount))),row(bold(tr('Sale total')),title(pesos(q.total)))),
    chooseMethod(),
    note(tr('To split the payment, divide the total among the methods.')),
    grid(...Object.entries(methods).map(([k,name])=>decimal(name,f[k],put(k)))),
    !!units(f.cash) && stack(decimal(tr('Cash received'),f.received,put('received'),{ref:selectOnce('received')}),
      decimal(tr('Net cash after rounding'),f.netCash,put('netCash')),pay.payload && row(tr('Change'),bold(pesos(pay.change)))),
    !!units(f.card) && decimal(tr('Actual card amount after rounding'),f.netCard,put('netCard')),
    !!units(f.card)&&h(Capture,{ui,purpose:'voucher',value:f.voucher,onChange:put('voucher')}),
    !!units(f.transfer)&&h(Capture,{ui,purpose:'transfer',value:f.transferProof,onChange:put('transferProof')}),
    (!!units(f.card)||!!units(f.transfer)) && note(tr('Card and bank payments are awaiting verification.')),
    pay.roundingConfirmed && block('soft',
      row(tr('Cash difference'),pesos(pay.payload.netCash-pay.payload.cash)),
      row(tr('Card difference'),pesos(pay.payload.netCard-pay.payload.card)),
      toggle(tr('I confirm the pending rounding adjustments'),f.round,put('round'))),
    dateReview && toggle(tr('I checked the document date and shift'),f.dateReviewed,put('dateReviewed')),
    (d?.original.repeated||ui.duplicate) && toggle(tr('I verified this is a separate sale'),f.distinct,put('distinct')),
    warn(changed||!ready?tr('The receipt changed. Review it again before taking payment.'):pay.error),
    primary(tr('Review payment'),()=>sale(pay),!!changed||!ready||!pay.payload||pay.roundingConfirmed&&!f.round||
      dateReview&&!f.dateReviewed||(d?.original.repeated||ui.duplicate)&&!f.distinct))

  return stack(
    !rows.length && !cart.paper && s.drafts.length>0 && box(title(tr('Pending sales')),s.drafts.map(x=>
      h('button',{type:'button',key:x.id,className:'hc-item',onClick:()=>setCart(resumeDraft(x))},
        h('span',null,bold(x.original.reference||labelId(x.id)),note(x.requested?tr('Awaiting review'):x.original.lineas[0]?.nombre)),
        pesos(x.original.total)))),
    row(title(d?tr('Sale ')+labelId(d.id):tr('Manual sale')),rows.length>0&&button(tr('Leave receipt'),()=>setCart({rows:[]}),'text')),
    rows.length>3&&button(tr('Go to reviewed total'),()=>summary.current?.focus(),'text'),
    !d&&h(Capture,{ui,purpose:'sale',value:cart.paper,onChange:paper=>setCart(old=>({...old,paper}))}),
    d?.original.document&&h(Capture,{ui,purpose:'sale',draft:true,key:d.id,value:{id:d.original.document,version:d.original.revision},
      onChange:paper=>setCart({rows:[],paper})}),
    ui.admin&&d?.original.document&&d.original.date&&d.original.date<s.day.date&&d.original.date<s.day.today&&
      fold(tr('Archive a receipt from an earlier date'),
        note(tr('This will remove the receipt from pending sales. Its image will be kept for reference without affecting the register or inventory.')),
        primary(tr('Review archiving without payment'),()=>ui.prepare('archiveTicket',{draft:d.id,date:d.original.date}),!!obsolete)),
    !frozen && stack(field(tr('Search to add'),filter,search,{type:'search',placeholder:tr('Product or alias')}),
      wrap(...matching.slice(0,6).map(p=>button('+ '+p.name,()=>{
        focusNext.current=rows.length
        reset({})
        ui.add(p)
        search('')
      },'',!p.price||!remaining(p,s)))),
      matching.length>6 && note(tr('Showing 6 of ')+matching.length+tr('. Narrow your search.')),
      !matching.length && note(tr('No matches. Check your products or add a new one.'))),
    obsolete && (d?.review?box(
      warn(tr('The review changed. Your edits have been kept but not applied.')),
      row(tr('On this device'),tr('Revision ')+cart.version),row(tr('In the store'),tr('Revision ')+d.review.version),
      ...d.review.rows.map((saved,i)=>{
        const local=rows.find(r=>r.index!=null&&r.index===saved.index)||(saved.index==null?rows[i]:null)
        const describe=(id,n)=>{const p=s.products.find(p=>p.id===id);return (p?.name||tr('Unidentified'))+' · '+n+(p&&piece(p)?tr(' pcs'):' kg')}
        return local&&local.id===saved.product&&local.count===saved.weight?null:block('soft',bold(tr('Line item ')+(i+1)),
          row('Local',local?describe(local.id,local.count):tr('Missing')),row(tr('Current'),describe(saved.product,saved.weight)))
      }),
      button(tr('Discard edits and open the current review'),()=>{setCart(resumeDraft(d));reset({})})):
      warn(tr('This receipt is no longer pending. Check the history before continuing.'))),
    d && row(note('Original · '+(d.original.date||tr('No date'))),bold(pesos(d.original.total))),
    rows.map((r,i)=>{
      const l=q.lines[i], p=l.product, original=d?.original.lineas[r.index]
      const allowed=original?active.filter(x=>original.candidates.includes(x.id)):active
      const pending=d?.pending.includes(r.index)
      return h('div',{key:i,className:'hc-box hc-ticket',role:'group','aria-label':tr('Line item ')+(i+1)+tr(' of ')+rows.length+(p?' · '+p.name:'')},
        row(block('kicker',tr('Line item ')+(i+1)),!frozen&&button(tr('Remove'),()=>update(rows.filter((_,n)=>n!==i)),'text')),
        original && note(original.nombre+' · '+pesos(original.importe)),
        frozen?bold(p?.name||original?.nombre):pick(tr('Item'),r.id,items(allowed),v=>edit(i,{id:v,approved:null})),
        grid(frozen?stat(tr('Quantity'),qty(original.piezas??original.gramos,p||{})):decimal(p&&piece(p)?tr('Pieces'):tr('Weight in kg'),r.count,v=>edit(i,{count:v}),
          {ref:selectOnce(i),'aria-invalid':!!l.error,'aria-description':l.error||undefined}),
          stat(tr('Unit price'),pesos(l.line?.price))),
        l.error?warn(l.error):row(note(tr('Remaining ')+qty(l.after,p)),bold(pesos(l.amount))),
        d&&!d.requested&&original&&button(tr('Request review'),()=>askOwner(r.index),'',!!obsolete),
        pending && (ui.admin && p?primary(tr('Review approval'),()=>ui.prepare('resolve',{
          draft:d.id,index:r.index,request:d.requestId,product:p.id,productVersion:p.version,
          source:p.sources[0],group:p.group_id,price:original.precio||p.price,authorizePrice:!!original.precio
        }),!p.sources.length||!!obsolete):ui.admin&&original?h(UnknownLine,{ui,d,index:r.index,original,obsolete,key:d.requestId}):note(tr('Waiting for an administrator.'))),
        p && !obsolete && ask(ui,tr('line item ')+(i+1),(d?tr('sale ')+d.id+tr(' · revision ')+cart.version+' · ':'')+tr('product ')+p.id+tr(' · version ')+p.version))
    }),
    rows.length>0 && h('div',{ref:summary,role:'group',tabIndex:-1,className:'hc-sum','aria-label':tr('Reviewed total')},
      stack(h('div',{'aria-live':'polite','aria-atomic':true},row(tr('Reviewed total'),bold(q.valid?pesos(q.total):tr('Pending')))),
      d&&q.valid&&d.original.total!==q.total&&warn(tr('The sum differs from the original.')),
      !cart.draft&&!cart.paper&&!ui.duplicate&&available.length>0&&
        stack(note(tr('Choose a payment method for the full amount.')),chooseMethod()),
      row(primary(tr('Continue to payment'),()=>reset({signature}),!ready),note(tr('Split or custom payment'))),
      !cart.draft&&!cart.paper&&!ui.duplicate&&(ui.data.onboarding?.answers.payments.includes('cash')??true)&&
        stack(decimal(tr('Cash received if change is needed'),f.tender,tender=>reset({...f,tender,tenderVersion:signature})),
          f.tender&&(tenderChanged?warn(tr('The receipt changed. Check the cash received.')):
            quickPay.payload?row(tr('Change'),bold(pesos(quickPay.change))):warn(quickPay.error)),
          button(f.tender?tr('Review cash payment'):tr('Review exact cash payment'),()=>sale(quickPay),'',
            !ready||!quickPay.payload||!q.total||tenderChanged)),
      d&&!frozen&&button(tr('Save review'),()=>ui.prepare('saveReview',review),'',!!obsolete||d.requested),
      !d && !cart.paper && fold(tr('Save as order'),field(tr('Order reference'),f.reference,put('reference')),
        button(tr('Review order'),()=>ui.prepare('order.save',{action:'save',reference:f.reference.trim(),
          lines:q.lines.map(({line:l})=>({product:l.product,...(l.pieces?{pieces:l.pieces}:{grams:l.grams})}))}),'',!ready||!f.reference?.trim())))))
}

function Cash({ui}) {
  const {checkout:s} = ui.data
  const [f,put] = useForm({direction:'1',method:'cash'})
  if (!s.day) return h(Opening,{ui})
  const counted = Object.fromEntries(Object.keys(methods).map(k=>[k,units(f[k])]))
  const diffs = Object.keys(methods).filter(k=>counted[k]!=null&&counted[k]!==s.totals[k])
  const amount = units(f.amount)
  return stack(row(title(tr('Today\'s register')),note(s.day.date)),
    grid(stat(tr('Opening cash'),pesos(s.day.opening)),stat(tr('Sales · ')+s.sales.filter(x=>!x.voided).length,pesos(s.sales.reduce((n,x)=>n+(x.voided?0:x.total),0)))),
    box(title(tr('Expected amounts')),...Object.entries(methods).map(([k,name])=>row(name,bold(pesos(s.totals[k])))),
      ask(ui,tr('shift'),s.day.id)),
    fold(tr('Cash in or out'),grid(pick(tr('Transaction'),f.direction,{'1':tr('Inflow'),'-1':tr('Outflow')},put('direction')),
      pick(tr('Method'),f.method,methods,put('method'))),decimal(tr('Amount'),f.amount,put('amount')),
      field(tr('Reason'),f.reason,put('reason')),field(tr('Reference'),f.ref,put('ref')),
      primary(tr('Review transaction'),()=>ui.prepare('move',{day:s.day.id,delta:amount*Number(f.direction),
        reason:f.reason.trim(),method:f.method,reference:f.ref||''}),!amount||!(f.reason?.trim().length>=3))),
    fold(tr('Sales and transactions'),s.sales.map(x=>h('details',{key:x.id},h('summary',null,labelId(x.id)+' · '+pesos(x.total)),
      stack(...x.lines.map(l=>row(l.name,pesos(l.amount))),h(EditSale,{ui,sale:x,key:x.version}),ask(ui,tr('sale'),x.id)))),
      s.moves.map(x=>h('div',{key:x.id},row(x.reason,pesos(x.delta))))),
    fold(tr('Payment checks · ')+s.checks.filter(x=>x.verified==null).length+tr(' pending'),
      s.checks.map(c=>h('div',{key:c.sale+c.method,className:'hc-soft'},row(methods[c.method]+' · '+labelId(c.sale),pesos(c.expected)),
        note(tr('Verified · ')+pesos(c.verified)),
        ui.admin&&c.verified==null&&h(Verify,{ui,c})))),
    fold(tr('Reconcile and close'),note(tr('Leave card or transfer blank until verified. Enter 0 only if you confirmed the amount.')),
      ...Object.entries(methods).map(([k,name])=>block('soft',row(bold(name),pesos(s.totals[k])),
        note(tr('Rounding · positive ')+pesos(s.summary[k].positive)+tr(' · negative ')+pesos(s.summary[k].negative)),
        decimal(tr('Confirmed · ')+name,f[k],put(k)),row(tr('Difference'),counted[k]==null?tr('Pending'):pesos(counted[k]-s.totals[k])),
        diffs.includes(k)&&field(tr('Reason for difference'),f['note'+k],put('note'+k)))),
      primary(tr('Review close'),()=>ui.prepare('close',{day:s.day.id,counted,expected:s.totals,
        explanations:Object.fromEntries(diffs.map(k=>[k,{tag:'Otro',note:f['note'+k].trim()}]))}),
        counted.cash==null||Object.keys(methods).some(k=>!!f[k]&&counted[k]==null)||diffs.some(k=>!(f['note'+k]?.trim().length>=3)))))
}

function Verify({ui,c,sale}) {
  const [f,put] = useForm()
  return stack(decimal(tr('Verified amount'),f.amount,put('amount')),field(tr('Verified reference'),f.ref,put('ref')),
    !c.document&&h(Capture,{ui,purpose:c.method==='card'?'voucher':'transfer',value:f.proof,onChange:put('proof')}),
    button(tr('Review verification'),()=>ui.prepare('verifyPayment',{sale:c.sale,method:c.method,
      amount:units(f.amount),reference:f.ref.trim(),version:sale?.version??ui.data.checkout.sales.find(x=>x.id===c.sale).version,
      ...(f.proof?{document:f.proof}:{}),closed:!!sale?.closed_at,confirm:true}),
      '',units(f.amount)==null||!(f.ref?.trim().length>=3)))
}

const views = localizedLabels({orders:'Orders',history:'History',closures:'Closings',purchases:'Purchases',reports:'Report',recipes:'Recipes',candidates:'Previous catalog',
  transformations:'Production',movements:'Movements',customers:'Customers',registers:'Registers and team',inbox:'Pending'})
const status = localizedLabels({pending:'Pending',preparing:'In preparation',delivered:'Delivered'})
const searchViews=['purchases','orders','recipes','transformations','movements','candidates']
const defaults=view=>view==='reports'?{from:asDate(),to:asDate(),product:''}:
  view==='history'?{date:asDate(),method:'',search:''}:view==='closures'?{date:''}:searchViews.includes(view)?{q:''}:{}
function Query({ui}){
  const {queryView,selectQuery:select}=ui
  const choices=ui.data.profile.historical?(ui.admin?{reports:views.reports,candidates:views.candidates}:{history:views.history}):
    ui.admin?views:{orders:views.orders,history:views.history,closures:views.closures,inbox:views.inbox}
  const view=Object.hasOwn(choices,queryView)?queryView:Object.keys(choices)[0]
  return stack(pick(tr('Look up'),view,choices,select),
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
    .map(([key,value])=>({from:tr('from'),to:tr('to'),method:tr('method'),date:tr('date')}[key])+' '+(methods[value]||value))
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
      view==='reports'&&stack(grid(field(tr('From'),f.from,put('from'),{type:'date'}),field(tr('To'),f.to,put('to'),{type:'date'})),
        field(tr('Product for report'),f.product,put('product'),{type:'search'}),!valid&&warn(tr('Enter a valid date range.'))),
      ['history','closures'].includes(view)&&field(tr('Opening date · leave blank for all'),f.date,put('date'),{type:'date'}),
      view==='history'&&stack(field(tr('Receipt number, reference or product'),f.search,put('search'),{type:'search'}),
        pick(tr('Payment method'),f.method,{'':tr('All'),...methods},put('method'))),
      searchViews.includes(view)&&field(view==='purchases'?tr('Find a note or payment'):tr('Search in ')+views[view],f.q,put('q'),{type:'search'}),
      h('button',{type:'submit',disabled:!valid},tr('Apply filters'))),
    edited?note(tr('Apply filters to view results.')):
    page?.failed?box(warn(tr('This session cannot run this query.')),button(tr('Retry'),()=>again(retry+1))):
      !data?note(tr('Looking up…')):h(QueryResult,{view,data,ui,key:path}),
    !edited&&(!!next||!!trail.length)&&row(button(tr('Previous page'),()=>change(trail.slice(0,-1)),'',!trail.length),
      note(tr('Page ')+(trail.length+1)),button(tr('Next page'),()=>change([...trail,next]),'',!next)),
    !edited&&data&&ask(ui,views[view],[tr('view ')+view,...safeFilters,tr('update ')+ui.data.cursor].join(' · ')))
}
function QueryResult({view,data,ui}) {
  const [form,put] = useForm({method:'transfer'})
  if(view==='customers')return h(Customers,{ui,data})
  if(view==='candidates')return stack(title(tr('Previous catalog')),note(tr('Pending rows · ')+data.pendingCount),
    h(StageItem,{ui}),...data.candidates.map(item=>h(Candidate,{key:item.id,item,ui})))
  if(view==='registers')return h(Registers,{ui,data})
  if(view==='inbox')return stack(title(tr('Pending')),
    ...(data.exceptions||[]).map(item=>{
      const d=ui.data.checkout.drafts.find(x=>x.id===item.draft)
      const current=d&&(d.review?.version??0)===item.revision&&
        (item.pending===0?!d.requested:d.requestId===item.request)
      const occupied=ui.cart.rows.length>0
      return box(row(bold(tr('Receipt ')+labelId(item.draft)),note(tr('Revision ')+item.revision)),
        note(item.pending?(ui.admin?tr('Awaiting approval'):tr('Waiting for an administrator'))+' · '+item.pending+tr(' of ')+item.lines:tr('Approved. Review the sale before taking payment.')),
        !current?warn(tr('Refresh to check the latest review.')):occupied?
          note(tr('Finish or save the current sale before opening this receipt.')):
          button(tr('Open receipt ')+labelId(item.draft),()=>{ui.setCart(resumeDraft(d));ui.go('sale')}))
    }),
    ui.admin&&data.routines&&h(Routines,{ui,r:data.routines,reports:data.reports||[]}),
    ...((data.transferable||[]).filter(d=>uuid(d.id)).map(d=>fold(tr('Another device · ')+labelId(d.id),
      bold(operationNames[d.type]||d.type),note(tr('Continuing here will disable the previous link. You will still need to review and confirm.')),
      button(tr('Continue on this device'),()=>ui.resume(d.id),'',Date.parse(d.expiresAt)<=Date.now())))),
    ui.data.profile.alerts&&ui.data.preferences?.alerts!==false?h(NoticeList,{ui}):note(tr('Alerts are disabled for the business or profile.')),
    !ui.admin&&data.failed>0&&warn(tr('Failed alerts · ')+data.failed),
    ui.admin&&grid(stat(tr('Overdue reminders'),data.due),stat(tr('Errors'),data.failed)),
    ui.admin&&data.due>0&&button(tr('View customers'),()=>ui.selectQuery('customers')),
    !data.drafts.length&&note(tr('No pending proposals.')),
    ...data.drafts.filter(d=>uuid(d.id)).map(d=>box(row(bold(operationNames[d.type]||d.type),note(labelId(d.operationId))),
      note(tr('Expires at ')+new Date(d.expiresAt).toLocaleTimeString(uiLocale())),
      button(tr('Review proposal · ')+labelId(d.id),()=>ui.review(d.id),'',Date.parse(d.expiresAt)<=Date.now()))))
  if(view==='closures')return h(Closures,{ui,data})
  if(view==='history') return stack(title(tr('Sales history')),
    ui.admin&&h(ArchivedTickets,{ui}),
    data.items.length===0&&note(tr('No sales on this date.')),
    data.items.map(x=>h('div',{className:'hc-box',key:x.draft},
      row(bold(x.reference||labelId(x.id||x.draft)),pesos(x.total)),
      note((x.id?tr('Recorded'):tr('Under review'))+' · '+(x.name||tr('Sale'))+' · '+(x.day||tr('No shift'))),
      x.id&&h(Ticket,{ui,id:x.id}),x.id&&ask(ui,tr('sale'),x.id))),
    data.next&&note(tr('More sales on the next page.')))
  if(view==='reports')return h(Report,{ui,data})
  if(view==='purchases') return stack(fold(tr('New supplier'),field(tr('Name'),form.name,put('name')),
    button(tr('Review new record'),()=>ui.prepare('supplier.save',{name:form.name.trim()}),'',!form.name?.trim())),
    data.suppliers.length>0&&h(Purchase,{ui,data}),
    title(tr('Supplier balances')),data.suppliers.map(s=>h('div',{key:s.id},row(s.name,bold(pesos(s.balance))))),
    !data.suppliers.length && note(tr('No suppliers yet.')),
    data.notes.map(n=>h(PurchaseNote,{ui,n,data,key:n.id})))
  const records=data[view]??[]
  return stack(row(title(views[view]),note(records.length+tr(' records'))),
    view==='movements'&&h(Movement,{ui,data}),
    view==='recipes'&&fold(tr('New recipe'),h(Recipe,{ui})),
    view==='transformations'&&fold(tr('Record production'),h(Production,{ui})),
    !records.length && note(tr('No matching records yet.')),
    records.map(r=>{
      const next = (action,label) => button(label,()=>ui.prepare('order.save',{id:r.id,action},{order:r.version}))
      const v=r.versions?.[0]
      return h('div',{className:'hc-box',key:r.id},
        row(bold(r.reference||r.name||labelId(r.id)),view==='orders'?pesos(r.total):note(r.date||r.performedOn||'')),
        view==='orders' && stack(note(r.cancelled?tr('Canceled'):status[r.status]+(r.sale?tr(' · Paid'):r.draft?tr(' · At register'):'')),
          ...r.lines.map(l=>row(l.nombre,pesos(l.importe))),
          !r.cancelled&&wrap(r.status==='pending'&&next('prepare',tr('Prepare')),r.status==='preparing'&&next('deliver',tr('Deliver')),
            !r.draft&&!r.sale&&next('checkout',tr('Send to register')),!r.draft&&r.status!=='delivered'&&next('cancel',tr('Cancel order')))),
        view==='recipes' && v && stack(note(tr('Version ')+v.version+' · '+v.outputSourceName),
          ...v.ingredients.map(l=>row(l.sourceName,qty(l.grams,{}))),row(tr('Yield'),qty(v.outputGrams,{})),v.instructions,
          r.versions.length>1&&fold(tr('Previous versions'),...r.versions.slice(1).map(prev=>box(
            bold(tr('Version ')+prev.version+' · '+prev.outputSourceName),
            ...prev.ingredients.map(l=>row(l.sourceName,qty(l.grams,{}))),row(tr('Yield'),qty(prev.outputGrams,{})),prev.instructions))),
          fold(tr('Create new version'),h(Recipe,{ui,recipe:r,key:r.version})),
          fold(tr('Prepare recipe'),h(Production,{ui,recipe:r,key:r.version}))),
        view==='transformations' && stack(row(tr('Inflow'),qty(r.inputGrams,{})),row(tr('Outflow'),qty(r.outputGrams,{})),row(tr('Waste'),qty(r.lossGrams,{}))),
        view==='movements' && stack(note(r.reason),qty(r.grams,{})),
        ask(ui,views[view],r.id))
    }))
}
function PaySupplier({ui,n}) {
  const [f,put] = useForm({method:'transfer'})
  const amount = units(f.amount)
  return stack(decimal(tr('Payment'),f.amount,put('amount')),pick(tr('Payment method'),f.method,methods,put('method')),
    field(tr('Payment reference'),f.ref,put('ref')),button(tr('Review payment'),()=>ui.prepare('supplier.pay',
      {note:n.id,amount,method:f.method,day:ui.data.checkout.day?.id??null,reference:f.ref.trim()}),'',
      !amount||amount>n.balance||!f.ref?.trim()||f.method==='cash'&&!ui.data.checkout.day))
}

const operationNames = localizedLabels({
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
})
const captions = localizedLabels({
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
})
function detail(ui,key,value) {
  const label=key==='evidence'&&typeof value==='string'?tr('Evidence'):Object.hasOwn(captions,key)?captions[key]:key
  if(key==='payments'&&Array.isArray(value))return row(label,value.map(m=>methods[m]||String(m)).join(', '))
  if(key==='favorites'&&Array.isArray(value))return row(label,value.map(id=>ui.data.checkout.products.find(p=>p.id===id)?.name||labelId(id)).join(', ')||tr('None'))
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
  const choices={method:methods,from:methods,to:methods,condition:conditions,species,presentation,kind:movementKinds,saleUnit:{kg:tr('Kilogram'),piece:tr('Piece')},
    sector:sectors,policy:inventoryPolicies,tone:tones,units:saleUnits,initialView:destinations,status:stepsStatus,
    language:{en:tr('English'),es:tr('Spanish')},density:{normal:'Normal',compact:tr('Compact')},
    // Existing closing records and the API use these fixed category identifiers.
    tag:{Conteo:tr('Count'),'Medio de pago':tr('Payment method'),'Ticket pendiente':tr('Pending receipt'),Otro:tr('Other')},
    action:{prepare:tr('Prepare'),save:tr('Save'),deliver:tr('Deliver'),cancel:tr('Cancel'),checkout:tr('Send to register'),
      link:tr('Link and keep current price'),create:tr('Create product'),skip:tr('Skip')}}[key]
  let display=String(value)
  if (readable) display=readable
  else if(key==='source'&&Object.hasOwn(setupSources,value))display=setupSources[value]
  else if(key==='step')display=setupLabels[value]||String(value)
  else if (choices&&Object.hasOwn(choices,value)) display=String(choices[value])
  else if (typeof value==='boolean') display=value?tr('Yes'):'No'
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
  if(type==='open')money('opening',tr('Proposed opening cash'))
  if(type==='close')for(const [k,name] of Object.entries(methods))money(k,tr('Count of ')+name,p.counted[k],k!=='cash')
  if(type==='move')money('delta',tr('Transaction amount'),Math.abs(p.delta))
  if(type==='supplier.pay'||type==='verifyPayment')money('amount',tr('Proposed amount'))
  if(type==='product.update'||type==='product.create'){
    const byPiece=p.saleUnit==='piece'
    money(byPiece?'priceCentsPerPiece':'priceCentsPerKg',byPiece?tr('Proposed price per piece'):tr('Proposed price per kg'))
  }
  if(type==='purchase.receive'&&!p.opening&&Array.isArray(p.lines))
    p.lines.forEach((line,i)=>money('cost'+i,tr('Line cost ')+(i+1),line.cost))
  if(type==='sale'&&!p.roundingConfirmed&&!Object.keys(p.evidence||{}).length){
    for(const [k,name] of Object.entries(methods))money(k,tr('Assign to ')+name,p[k]||0,true)
    money('received',tr('Received from customer'),p.received||0,true)
  }
  for(const [key,label] of [['reason',tr('Proposed reason')],['reference',tr('Proposed reference')]]){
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
      if(p[key]&&!next[key])error ||= tr('Complete this field ')+label+'.'
      continue
    }
    const value=units(f[key])
    if(value==null&&!(optional&&!f[key]))error ||= tr('Check the amount for ')+label+'.'
    if(type==='sale'||type==='close'||type==='purchase.receive')continue
    if(!value&&type!=='open')error ||= tr('Enter a positive amount.')
    next[key]=key==='delta'?Math.sign(p.delta)*value:key.startsWith('priceCents')?String(value):value
  }
  const extra=[]
  if(type==='purchase.receive'&&!p.opening){
    next.lines=p.lines.map((line,i)=>({...line,cost:units(f['cost'+i])}))
    if(next.lines.some(l=>!l.cost))error ||= tr('Each line needs a positive cost.')
    next.total=next.lines.reduce((sum,line)=>sum+line.cost,0)
    extra.push(row(tr('New total'),bold(pesos(next.total))))
  }
  if(type==='sale'&&Object.hasOwn(f,'cash')){
    const pay=payment(f,p.reviewTotal)
    if(pay.error)error ||= pay.error
    else if(!units(f.cash)&&units(f.received))error ||= tr('If no cash was paid, leave the received amount at zero.')
    else {
      Object.assign(next,pay.payload)
      extra.push(row(tr('Sale total'),bold(pesos(p.reviewTotal))),row(tr('Change'),bold(pesos(pay.change))))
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
      extra.push(row(tr('Difference · ')+name,pesos(count-p.expected[k])),
        field(tr('Reason · ')+name,reason,put('note'+k)))
      if(reason.trim().length<3)error ||= tr('Explain each closing discrepancy.')
      next.explanations[k]={tag:p.explanations?.[k]?.tag||'Otro',note:reason.trim()}
    }
  }
  return stack(title(tr('Edit proposal')),note(tr('Updating invalidates the previous link. The transaction will still need confirmation.')),
    ...fields.map(({key,label,money},i)=>money?decimal(label,f[key],put(key),{autoFocus:i===0}):
      field(label,f[key],put(key),{autoFocus:i===0,maxLength:200})),...extra,warn(error),
    primary(tr('Update proposal'),()=>save(next),!!error||busy||JSON.stringify(next)===JSON.stringify(p)),
    button(tr('Cancel edits'),back,'',busy))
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
  if(malformed) return box(warn(tr('Cannot review this proposal. Request a new one.')),button(tr('Back'),back))
  const fields=editableFields(type,p)
  if(editing&&valid&&!stale)return box(h(Revise,{draft,fields,busy,back:()=>edit(false),save:ui.revise}))
  return box(block('kicker',tr('Review before saving')),title(operationNames[type]||type),
    item&&row(tr('Current price of ')+item.name,pesos(item.price)),
    stale&&warn(tr('The product changed since this proposal was prepared. Check the product again.')),
    type==='onboarding.save'&&p.answers?.sector&&policyChange(ui.data.profile,p.answers.sector),
    type==='onboarding.save'&&p.answers?.historical&&!ui.data.profile.historical&&
      warn(tr('Historical practice mode is permanent. You will need another store to open a register and sell.')),
    type==='sale'&&stack(...p.lines.map(l=>row(name(l.product),qty(l.pieces??l.grams,{saleUnit:l.pieces?'piece':'kg'})+' × '+pesos(l.price))),
      ...Object.entries(methods).filter(([m])=>p[m]>0).map(([m,n])=>row(n,pesos(p[m]))),
      p.cash>0&&row(tr('Received'),pesos(p.received)),p.cash>0&&row(tr('Change'),pesos(p.received-p.netCash)),
      p.roundingConfirmed&&row(tr('Pending rounding adjustment'),pesos(p.netCash-p.cash+p.netCard-p.card)),
      p.document&&detail(ui,'document',p.document),p.evidence&&Object.keys(p.evidence).length>0&&detail(ui,'evidence',p.evidence),
      row('Total',title(pesos(p.reviewTotal)))),
    type==='close'&&stack(...Object.keys(methods).map(m=>block('soft',row(methods[m],bold(pesos(p.counted[m]))),
      note(tr('Expected · ')+pesos(p.expected[m])),p.explanations?.[m]&&note(String(p.explanations[m].note))))),
    type==='open'&&row(tr('Opening cash'),bold(pesos(p.opening))),
    type==='profile.save'&&stack(row(tr('Business'),p.name),row(tr('Business type'),sectors[p.sector]),row(tr('Style'),p.tone),
      policyChange(ui.data.profile,p.sector),
      row(tr('Alerts'),p.alerts?tr('Yes'):'No'),row(tr('Settings'),p.onboarded?tr('Complete'):tr('In progress'))),
    type==='resolve'&&stack(p.product?row(tr('Product'),name(p.product)):row(tr('New product'),line.nombre),
      row(tr('Line item'),p.index+1),row(tr('Approved price'),pesos(p.price)),p.group&&detail(ui,'group',p.group),
      p.source&&detail(ui,'source',p.source),p.opening&&box(bold(tr('Physical count before the sale')),detail(ui,'opening',p.opening)),
      p.createOwn&&warn(tr('A separate stock source will be created.')),p.authorizeAlias&&warn(tr('An alias will be added for this item.'))),
    !['sale','open','close','profile.save','resolve'].includes(type) &&
      stack(...Object.entries(p).map(([key,value])=>detail(ui,key,value))),
    fold(tr('Transaction details'),note(draft.operationId),
      h('pre',{style:{whiteSpace:'pre-wrap',overflowWrap:'anywhere',fontSize:12}},draft.summary)),
    wrap(fields.length>0&&button(tr('Edit proposal'),()=>edit(true),'',busy||checking||!valid||stale),
      button(tr('Simulate without saving')+(checking?'…':''),simulate,'',checking||busy||!valid||stale)),
    note(tr('Only the transaction type and reference will be added to the current chat.')),
    button(tr('Ask about this proposal'),ui.askDraft,'text',busy||checking||!valid||stale),
    simulation===false&&warn(tr('Could not verify the effect. Go back and check the current data.')),
    simulation&&block('soft',bold(tr('Simulation · no changes saved')),
      ...Object.entries(simulation).filter(([,v])=>typeof v==='number').map(([k,v])=>detail(ui,k,v)),
      ...(simulation.changes||[]).map(x=>stack(note(tr('Before')),detail(ui,x.field,x.before),note(tr('Proposal')),detail(ui,x.field,x.after))),
      simulation.affectedProducts?.length>0&&note(tr('Review these items · ')+simulation.affectedProducts.map(p=>p.name).join(', ')),
      simulation.invalidated?.length>0&&warn(tr('Check again · ')+simulation.invalidated.map(i=>setupLabels[i]).join(', '))),
    valid?note(tr('Valid until ')+new Date(expires).toLocaleTimeString(uiLocale())):warn(tr('The proposal expired. Review it again.')),
    primary(type==='sale'?tr('Confirm sale'):tr('Confirm change'),confirm,!valid||busy||checking||stale||simulation===false),
    button(tr('Go back without confirming'),back,'',busy||checking))
}

const messages = localizedLabels({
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
})
function errorCode(error) {
  return Object.keys(messages).find(k=>new RegExp('\\b'+k+'\\b').test(String(error?.code||error?.message)))
}
function sessionKey(){
  const state=host.state
  return state.focusedStoredSessionId.get()||state.focusedSessionId.get()||'new'
}
function BoundWorkspace({ctx,inbox,connect}) {
  const language=useValue(panelLanguage)
  const [saveFailed,setSaveFailed]=useState(false)
  function changeLanguage(code) {
    if(!Object.hasOwn(panelLocales,code))return
    panelLanguage.set(code)
    try {
      ctx.storage.set(languageKey,code)
      setSaveFailed(ctx.storage.get(languageKey,null)!==code)
    } catch {setSaveFailed(true)}
  }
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
  return h('section',{className:'hc-market','aria-label':'Hermes Commerce',lang:uiLocale()},h('style',null,styles),
    h('div',{style:{padding:'8px 14px 0'}},
      pick(tr('Panel language'),language,languageOptions,changeLanguage),
      saveFailed&&warn(tr('Language changed for this session only.'))),
    ready?h(Connection,{ctx,inbox,sid,current,key:JSON.stringify([epoch,connection,profile,sid])}):
      nativeProfile?h('article',null,block('kicker','Hermes Commerce'),title(tr('Open your business')),
        note(tr('To protect your information, this panel only opens with the local Commerce agent.')),
        primary(tr('Open Commerce'),connect),
        note(tr('A new chat will open beside the panel. No message will be sent.'))):
        h('article',null,title(tr('Select the business agent')),note(tr('The chat must belong to the active connection.'))))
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
  if(incompatible)return h('article',null,title(tr('Incompatible version')),
    warn(tr('This panel requires version ')+protocol+tr(' of the Commerce protocol. Update the service and plugin together.')),
    primary(tr('Check again'),reload))
  if(failed) return h('article',null,title(tr('Could not verify access')),
    warn(tr('Check the connection and local service. Unanswered requests will be checked when you return.')),
    primary(tr('Check connection'),reload))
  if(!data) return h('article',{role:'status'},tr('Opening your business…'))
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
      if(ctx.storage.get(storageKey,null)?.operationId!==p.operationId) throw Error(tr('No storage'))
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
      fail(messages[code]||tr('Could not verify the result. Check the connection to the store.'))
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
        tell(tr('No receipt yet. We kept the same proposal for review.'))
      } else throw Error('INVALID_RECEIPT')
    })
  }
  function ask(name,ref) {
    refer({name,ref,day:s.day?.id})
    tell('')
  }
  function insert(){
    if(context.day!==s.day?.id){refer(null);tell(tr('The shift changed. Select the record again.'));return}
    void guarded(async()=>{
      const ok=await host.composer.insertText(sid,tr('Look up ')+context.name+' ('+context.ref+'). ',{mode:'block'})
      if(live()) {
        tell(ok?tr('Reference added to the chat draft.'):tr('Reopen this chat to insert the reference.'))
        if(ok&&!context.pinned) refer(null)
      }
    })
  }
  const ui={data,admin,ctx,current,prepare,reload,focusProduct,ask,cart,setCart,duplicate,go,queryView,selectQuery,reset:()=>redraw(v=>v+1),
    askDraft:()=>guarded(async()=>{
      const ok=await host.composer.insertText(sid,tr('Explain this proposal for ')+(operationNames[draft.type]||tr('Commerce'))+
        ' ('+draft.id+tr(') without confirming it. '),{mode:'block'})
      if(live())tell(ok?tr('Reference added to the chat draft.'):tr('Reopen this chat to insert the reference.'))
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
  const tabs={...(historical?historicalDestinations:destinations),setup:admin?tr('Settings'):tr('My profile')}
  const overlay=!!(pending||draft||receipt)
  // Mount the saved form only with the version acknowledged by the operator.
  // A later refresh from another writer still preserves local edits.
  const syncing=receipt?.type==='onboarding.save'&&data.onboarding?.version<receipt.result.version
  return h('article',{className:data.preferences?.density==='compact'?'hc-compact':''},
    row(block('kicker','Hermes Commerce'+(['test','demo'].includes(data.diagnostics?.purpose)?tr(' · Lab'):'')),button(tr('Refresh'),reload,'text',busy)),
    row(h('h1',{ref:top,tabIndex:-1},data.profile.name),
      h('em',null,h('span',{className:'hc-dot'}),historical?tr('Historical practice · Register disabled'):s.day?tr('Register open'):tr('Register closed'))),
    note((admin?tr('Administration'):tr('Counter'))+' · '+(data.profile.sectorLabel||sectors[data.profile.sector]||tr('Commerce'))+' · MXN'),
    error&&warn(error),h('div',{role:'status'},busy?tr('Checking service…'):message),
    pending?box(title(tr('Checking transaction')),note(tr('Receipt number ')+labelId(pending.operationId)),
      h('p',null,tr('Avoid charging twice. Look up this attempt to retrieve its result.')),
      primary(tr('Retrieve result'),recover,busy)):
    receipt?box(block('kicker',tr('Record confirmed')),title(operationNames[receipt.type]||receipt.type),
      receipt.result.total!=null&&row('Total',bold(pesos(receipt.result.total))),
      receipt.result.change!=null&&row(tr('Change'),bold(pesos(receipt.result.change))),
      note(tr('Receipt number · ')+receipt.operationId),
      syncing&&note(tr('Loading saved settings…')),
      historical&&receipt.type==='onboarding.save'&&receipt.result.complete&&bold(tr('Historical practice complete')),
      primary(tr('Continue'),()=>done(null),syncing),
      receipt.type==='sale'&&button(tr('New sale'),()=>{done(null);go('sale')})):
    draft&&h(Review,{ui,draft,confirm,busy,key:draft.id,back:()=>{setDraft(null);fail('')}}),
    h('div',{hidden:overlay},stack(
      h('nav',{'aria-label':tr('Counter')},Object.entries(tabs).map(([v,label])=>
        h('button',{key:v,type:'button','aria-current':v===view?'page':undefined,disabled:busy,onClick:()=>{
          go(v);fail('');tell('');if(!context?.pinned)refer(null)
        }},label+(v==='sale'&&cart.rows.length?' · '+cart.rows.length:'')))),
      context&&block('soft',bold(tr('Context · ')+context.name),note(context.ref),
        wrap(button(tr('Add to chat'),insert,'',busy),button(context.pinned?tr('Unpin'):tr('Pin'),()=>refer({...context,pinned:!context.pinned})),
          button(tr('Remove'),()=>refer(null),'text'))),
      h('fieldset',{'aria-label':tabs[view],disabled:busy,style:{border:0,padding:0,margin:0,minWidth:0}},
        !syncing&&h(screens[view],{ui,key:view+revision}))))
  )
}

export default {
  id,name:'Hermes Commerce',description:tr('Catalog, sales and register alongside your conversation.'),
  register(ctx){
    panelLanguage=atom(readLanguage(ctx.storage))
    const inbox=atom(null)
    let close=null,disposed=false,connecting=false
    async function connect(){
      if(disposed||connecting||!nativeProfile)return
      connecting=true
      try {
        await host.newChat({connectionId:'local',profile:nativeProfile})
        if(!disposed) open()
      } catch {
        if(!disposed)host.notify({kind:'warning',message:tr('Select the local Commerce agent and reopen My business.')})
      } finally {connecting=false}
    }
    function open(){
      if(close) return host.revealPane('plugin-workspace:'+id)
      close=host.openWorkspace(id,{title:tr('My business'),minWidth:'20rem',dock:{pane:'workspace',pos:'right'},
        render:()=>h(BoundWorkspace,{ctx,inbox,connect}),onClose:()=>{close=null;inbox.set(null)}})
    }
    ctx.onDispose(()=>{disposed=true;close?.()})
    const launcher=(label,action)=>h('button',{type:'button',onClick:action,title:label,
      style:{display:'inline-flex',alignItems:'center',gap:7,padding:'6px 9px',fontSize:13,fontWeight:600,
        color:'inherit',borderRadius:9,border:'1px solid var(--border)',cursor:'pointer'}},
      h('svg',{width:16,height:16,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.8,'aria-hidden':true},
        h('path',{d:'M4 10v11h16V10M2 9l2-6h16l2 6a3.3 3.3 0 0 1-6.7 0 3.3 3.3 0 0 1-6.6 0A3.3 3.3 0 0 1 2 9ZM9 21v-7h6v7'})),label)
    ctx.registerMany([
      {id:'composer',area:COMPOSER_AREAS.leading,render:()=>launcher(tr('My business'),open)},
      {id:'palette',area:PALETTE_AREA,data:{id:id+'.open',label:tr('Open my business'),keywords:[tr('store'),tr('register'),tr('sell')],run:open}},
      {id:'nav',area:SIDEBAR_NAV_AREA,data:{path:area,label:tr('My business'),codicon:'organization'}},
      {id:'page',area:ROUTES_AREA,data:{path:area},render:()=>h(BoundWorkspace,{ctx,inbox,connect})},
      {id:'proposal',area:TRANSCRIPT_DIRECTIVE_AREA,data:{name:'comercio',
        render:({attrs,streaming,sessionId})=>!streaming&&uuid(attrs?.id)&&sessionId?
          launcher(tr('Review proposal · ')+labelId(attrs.id),()=>{
            if(nativeProfile&&(host.state.connectionId.get()!=='local'||host.state.profile.get()!==nativeProfile))return
            if(sessionId!==sessionKey()) return host.notify({kind:'warning',message:tr('Select the chat for this proposal.')})
            open()
            inbox.set({sid:sessionId,id:attrs.id})
          }):null}}
    ])
  }
}

const paperNames=localizedLabels({sale:'Sales receipt',purchase:'Purchase invoice',voucher:'Card receipt',transfer:'Bank transfer receipt',archive:'Archived receipt'})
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
    },tr('Upload unconfirmed. Retry with the same file or look up the saved document.'))
  }
  function restore(){
    void run(async()=>{
      const {documents}=await ui.ctx.rest('/documents')
      const recent=documents.filter(d=>d.purpose===purpose&&d.state==='open'&&uuid(d.id)&&d.version>=2)
      if(live()){
        list(recent)
        if(!recent.length)fail(tr('No documents of this type available.'))
      }
    },tr('Could not retrieve documents.'))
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
    },tr('Could not retrieve this version. Check the document.'))
  }
  function recognize(){
    void run(async()=>{
      const response=await ui.ctx.rest('/recognize',{method:'POST',timeoutMs:45000,body:{id:value.id,version:value.version}})
      if(response.id!==value.id||response.version!==value.version||!response.kind)throw Error()
      if(live())read(response)
    },tr('The local scanner could not read this document. Enter the data manually.'))
  }
  const safe=purpose==='sale'||purpose==='purchase'
  const preview=file||original
  return fold(paperNames[purpose]+(value?tr(' · attached'):tr(' · attach')),
    note(safe?tr('Include only this document, without bank receipts or third-party data. Review the image before saving.'):
      tr('Private proof of this payment. It stays out of the scanner and chat.')),
    adding?note(tr('Add page ')+(pages+1)+tr(' in order. The scanner will read all pages.')):
      retake&&warn(tr('Replacing this photo keeps the previous one on file. Review the line items against the new image before continuing.')),
    (!value||retake) && stack(h('label',null,tr('Photo or file · up to 15 MiB'),h('input',{type:'file',accept:accepted.join(','),disabled:busy,
      onChange:e=>{
        const selected=e.target.files?.[0]
        e.target.value=''
        if(!selected)return
        choose(null)
        void run(async()=>{
          const blob=await photo(selected)
          if(live())choose({...blob,...(retake?{id:value.id,version:value.version,slot:adding?pages+1:slot}:{id:randomUuid()}),operationId:randomUuid()})
        },tr('Choose a JPEG, PNG or WebP up to 15 MiB.'))
      }})),
      retake?button(tr('Cancel retake'),()=>{choose(null);replace(false)},'text',busy):button(tr('Find saved documents'),restore,'text',busy),
      docs.map(d=>h('button',{key:d.id,type:'button',disabled:busy,onClick:()=>attach(d)},
        labelId(d.id)+' · '+new Date(d.createdAt).toLocaleString(uiLocale())))),
    value&&note(tr('Document ')+labelId(value.id)+tr(' · version ')+value.version),
    value&&pages>1&&!retake&&pagePicker(pages,original?slot:null,show,busy),
    preview&&stack(h('div',{style:{maxHeight:'48vh',overflow:'auto'}},h('img',{alt:paperNames[purpose],
      style:{display:'block',width:zoom?'auto':'100%',maxWidth:zoom?'none':'100%',height:'auto'},
      src:'data:'+preview.mime+';base64,'+preview.data})),button(zoom?tr('Fit image'):tr('View full size'),()=>magnify(!zoom),'text')),
    file&&wrap(primary(adding?tr('Save new page'):retake?tr('Save new version'):tr('Save to store'),upload,busy),button(tr('Discard image'),()=>choose(null),'',busy)),
    value&&!retake&&wrap(!original&&button(tr('View original'),()=>show(),'',busy),safe&&button(tr('Scan locally'),recognize,'',busy),
      safe&&!!pages&&pages<5&&button(tr('Add page'),()=>{replace('append');read(null)},'',busy),
      button(tr('Retake photo'),()=>{replace(true);read(null)},'',busy),
      !draft&&button(tr('Unlink'),()=>attach(null),'text',busy)),
    busy&&note(tr('Processing document…')),warn(error),
    reading?.kind==='restricted'?warn(tr('This document requires different handling. Check whether it is a payment receipt and correct the type before recording it.')):
      reading&&block('soft',bold(tr('Unconfirmed scan')),
        h('pre',{style:{whiteSpace:'pre-wrap',font:'inherit'}},reading.text||tr('No text found.')),
        reading.kind===purpose&&reading.lines?.length>0?stack(
          note((reading.reference||tr('No receipt number'))+' · '+(reading.date||tr('Check the date'))),
          reading.repeated&&warn(tr('A similar scan exists. Check the history before continuing.')),
          ...reading.lines.map(l=>row(l.nombre,qty(l.piezas??l.gramos,{saleUnit:l.piezas?'piece':'kg'}),pesos(l.importe))),
          row(tr('Scanned total'),bold(pesos(reading.total))),
          purpose==='sale'&&!draft&&(ui.cart.rows.length?note(tr('Your manual entries are still here. Remove them first to start from the scan.')):
            button(tr('Review scanned draft'),()=>ui.prepare('fromReading',{document:value.id,version:value.version}),'',busy)),
          note(purpose==='purchase'?tr('Verify the amounts and complete each item.'):tr('Check the scan before selecting products. Preparing the receipt does not record payment.'))):
          note(tr('Compare the text with the paper original. Enter the items in the transaction fields.'))))
}

function Customers({ui,data}) {
  const [search,filter]=useState('')
  const [selected,edit]=useState('')
  const rows=data.customers.filter(c=>norm(c.name).includes(norm(search)))
  const person=data.customers.find(c=>c.id===selected)
  if(person||selected==='new')return stack(button(tr('‹ Customers'),()=>edit(''),'text'),
    h(CustomerForm,{ui,person,key:selected}))
  return stack(row(title(tr('Customers')),button(tr('New customer'),()=>edit('new'))),
    field(tr('Find customer'),search,filter,{type:'search'}),
    !rows.length&&note(tr('No matches in the list.')),
    rows.map(c=>h('button',{key:c.id,type:'button',className:'hc-item',onClick:()=>edit(c.id)},
      h('span',null,bold(c.name),note(c.consent?tr('Contact authorized'):tr('No permission to contact'))),
      c.reminder&&note(c.reminder))),
    data.customers.length>=100&&note(tr('Showing up to 100 records.')))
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
      downloadFile(tr('customer-')+labelId(person.id)+'.json',JSON.stringify(data,null,2),'application/json')
    }catch{fail(true)}finally{working(false)}
  }
  const changed=person?.version!==f.version
  const versions=person?{customer:f.version}:{}
  const available=ui.data.checkout.sales.filter(s=>!person?.sales.includes(s.id))
  function save(){
    ui.prepare('customer.save',{id:person?.id||randomUuid(),name:f.name.trim(),contact:f.consent?f.contact.trim():'',
      consent:f.consent,reminder:f.consent&&f.reminder?f.reminder:null,retentionUntil:f.retentionUntil||null},versions)
  }
  return stack(title(person?tr('Customer record'):tr('Add customer')),
    changed&&warn(tr('The record changed. Reopen it to edit the latest version.')),
    field(tr('Customer name'),f.name,put('name'),{maxLength:120}),
    toggle(tr('The customer authorized storing contact details and linking sales'),f.consent,
      consent=>set(old=>consent?{...old,consent}:{...old,consent,contact:'',reminder:'',sale:''})),
    f.consent&&stack(field(tr('Contact'),f.contact,put('contact'),{maxLength:160}),
      field(tr('Internal reminder'),f.reminder,put('reminder'),{type:'date'}),note(tr('This action sends no messages.'))),
    field(tr('Retain until'),f.retentionUntil,put('retentionUntil'),{type:'date'}),
    note(tr('After this date, the record will be anonymized and its sales unlinked. Leave blank to keep the record indefinitely.')),
    late&&warn(tr('Schedule the reminder before the record expires.')),
    person?.consent&&!f.consent&&warn(tr('Saving will remove contact details and the reminder and unlink associated sales.')),
    primary(tr('Review customer'),save,!f.name.trim()||changed||!!late),
    ui.admin&&person&&fold(tr('Private customer export'),note(tr('Includes the saved record and linked sales. Keep the file in a private place.')),
      button(tr('Download customer JSON'),download,'',changed||busy||person.consent!==f.consent),downloadError&&warn(tr('Could not download the record. Refresh and reopen it.'))),
    person?.consent&&f.consent&&box(title(tr('Associated sales')),
      ...person.sales.map(s=>row(tr('Sale ')+labelId(s),ask(ui,tr('sale'),s))),
      !person.sales.length&&note(tr('No linked sales.')),
      available.length>0&&stack(pick(tr('Sale from this shift'),f.sale,items(available.map(s=>({id:s.id,name:labelId(s.id)+' · '+pesos(s.total)}))),put('sale')),
        button(tr('Review sale link'),()=>ui.prepare('customer.link',{id:person.id,sale:f.sale},versions),'',
          !f.sale||changed||f.name!==person.name||f.contact!==person.contact||f.reminder!==(person.reminder||'')))))
}

function Registers({ui,data}){
  const [f,put]=useForm({name:'',location:'',person:'',code:''})
  const {registers,assignments,operators,closures,totals}=data
  const active=operators.filter(o=>o.active)
  const blocked=registers.length===1&&!!registers[0].day
  const full=active.filter(o=>o.role==='cashier').length>=registers.length
  return stack(title(tr('Registers and team')),
    ...registers.map(r=>box(row(bold(r.name),r.day?tr('Open · ')+pesos(r.opening):tr('Closed')),
      note(labelId(r.id)+' · '+(ui.data.checkout.locations.find(l=>l.id===r.locationId)?.name||tr('Main'))))),
    fold(tr('New register'),blocked&&warn(tr('Close the shift before enabling multiple registers.')),
      field(tr('Register name'),f.name,put('name'),{maxLength:80}),
      pick(tr('Register location'),f.location,items(ui.data.checkout.locations),put('location')),
      button(tr('Review new register'),()=>ui.prepare('register.create',{id:randomUuid(),name:f.name.trim(),locationId:f.location}),'',
        blocked||!f.name.trim()||!f.location)),
    fold(tr('Invite a cashier'),note(tr('Use the public code from the cashier\'s separate profile. Never share credentials.')),
      full&&warn(tr('Each active cashier needs a register.')),
      field(tr('Cashier name'),f.person,put('person'),{maxLength:80}),
      field(tr('Public code'),f.code,put('code'),{autoComplete:'off',maxLength:64}),
      button(tr('Review new cashier'),()=>ui.prepare('operator.add',{name:f.person.trim(),code:f.code.trim()}),'',
        full||!f.person.trim()||!/^[a-f0-9]{64}$/.test(f.code.trim()))),
    ...active.map(person=>{
      const assignment=assignments.find(a=>a.userId===person.id)
      return h(Assignment,{key:person.id+'-'+assignment?.registerId,ui,data,person,previous:assignment?.registerId||null})
    }),
    fold(tr('Today\'s closings · ')+closures.length,row(tr('Sales'),pesos(totals.sales)),row(tr('Cash counted'),pesos(totals.countedCash)),
      ...closures.map(c=>row(registers.find(r=>r.id===c.registerId)?.name,pesos(c.reconciliation.sales)))))
}

function Assignment({ui,data,person,previous}){
  const [id,set]=useState(previous||'')
  const [code,change]=useState('')
  const cashier=person.role==='cashier'
  const allowed=data.registers.filter(r=>!cashier||!data.assignments.some(a=>a.role==='cashier'&&a.userId!==person.id&&a.registerId===r.id))
  return box(row(bold(person.name),note(cashier?tr('Counter'):tr('Administration'))),note(labelId(person.id)),
    data.registers.length>1&&stack(pick(tr('Register for ')+person.name,id,items(allowed,tr('Unassigned')),set),
      button((id?tr('Review assignment for '):tr('Remove assignment for '))+person.name,()=>ui.prepare('register.assign',
        {userId:person.id,registerId:id||null,previousRegisterId:previous}),'',(id||null)===previous)),
    cashier&&fold(tr('Link another device'),field(tr('Public code of the other device'),code,change,{autoComplete:'off',maxLength:64}),
      note(tr('Both devices will share transactions for ')+person.name+'.'),
      button(tr('Review device link'),()=>ui.prepare('operator.pair',{id:person.id,code:code.trim()},{operator:person.version}),'',
        !/^[a-f0-9]{64}$/.test(code.trim()))),
    cashier&&fold(tr('Remove access'),warn(tr('Access will be revoked for ')+person.name+tr(' on their devices.')),
      button(tr('Review revocation'),()=>ui.prepare('operator.revoke',{id:person.id},{operator:person.version})) ))
}

const species=localizedLabels({otro:'Other or not applicable',res:'Beef',cerdo:'Pork',pollo:'Chicken'})
const presentation=localizedLabels({bulk:'Bulk',whole:'Whole carcass',half:'Half carcass',quarter:'Quarter carcass'})
const blankPurchaseLine=()=>({key:randomUuid(),item:'',count:'',cost:'',location:'',condition:'',species:'otro',presentation:'bulk'})
function Purchase({ui,data}){
  const [f,put]=useForm({supplier:'',date:asDate(),reference:'',total:'',exception:'',opening:false})
  const [rows,setRows]=useState(()=>[blankPurchaseLine()])
  const inventory=ui.data.inventory
  const selected=data.suppliers.find(x=>x.id===f.supplier)
  const choices=[...inventory.sources.filter(x=>x.openingDocumented).map(x=>({...x,name:x.name+' · kg'})),
    ...ui.data.checkout.products.filter(p=>p.active&&piece(p)).map(p=>({...p,name:p.name+tr(' · piece'),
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
      row(bold(tr('Line item ')+(i+1)),rows.length>1&&button(tr('Remove'),()=>setRows(rows.filter(t=>t.key!==r.key)),'text')),
      pick(tr('Item received'),r.item,{...items(choices),new:tr('New stock source by weight')},edit('item')),
      creating&&stack(field(tr('New source name'),r.sourceName,edit('sourceName')),
        toggle(tr('I confirmed the previous weight was zero'),r.zeroBefore,edit('zeroBefore'))),
      !perPiece&&r.item&&toggle(tr('Create a product for sale from this delivery'),r.create,edit('create')),
      product&&stack(creating?note(tr('The product will use the new source name.')):field(tr('Product name for sales'),r.productName,edit('productName')),
        pick(tr('Sales group'),r.group||'',items(ui.data.catalog.groups),edit('group')),
        decimal(tr('Retail price per kg'),r.price,edit('price'))),
      perPiece&&!target.opened&&toggle(tr('I confirmed the previous piece count was zero'),r.zeroBefore,edit('zeroBefore')),
      grid(decimal(perPiece?tr('Pieces received'):tr('Kilograms received'),r.count,edit('count')),decimal(tr('Line item cost'),r.cost,edit('cost'))),
      grid(pick(tr('Destination'),r.location,items(inventory.locations),edit('location')),
        pick(tr('Status'),r.condition,{'':tr('Select'),...conditions},edit('condition'))),
      !perPiece&&grid(pick(tr('Species'),r.species,species,edit('species')),pick(tr('Package size'),r.presentation,presentation,edit('presentation'))))
  })
  const sum=lines.reduce((n,l)=>n+l.cost,0)
  const ready=selected&&f.date&&f.reference.trim()&&total&&(f.opening||(lines.length===rows.length&&sum===total))
  function receive(){
    ui.prepare('purchase.receive',{supplier:selected.id,reference:f.reference.trim(),date:f.date,opening:f.opening,lines,total,
      ...(!f.opening&&f.paper?{document:f.paper.id,revision:f.paper.version}:{}),exception:f.exception.trim()},expected)
  }
  return fold(tr('Receive purchase or record prior debt'),
    pick(tr('Invoice supplier'),f.supplier,items(data.suppliers),put('supplier')),
    toggle(tr('Record prior debt only'),f.opening,put('opening')),
    f.opening?warn(tr('This increases the amount owed without changing stock.')):
      h(Capture,{ui,purpose:'purchase',value:f.paper,onChange:put('paper')}),
    grid(field(tr('Issue date'),f.date,put('date'),{type:'date'}),field(tr('Supplier invoice number'),f.reference,put('reference'))),
    decimal(tr('Invoice total'),f.total,put('total')),
    !f.opening&&stack(note(tr('Choose a source with an opening count or a product sold by the piece.')),...fields,
      button(tr('Add line item'),()=>setRows([...rows,blankPurchaseLine()]),'',rows.length>=100),
      row(tr('Sum of completed lines'),bold(pesos(sum))),
      !!total&&sum!==total&&warn(tr('The sum must match the invoice total.'))),
    fold(tr('Similar invoice found'),field(tr('What makes this one different'),f.exception,put('exception'))),
    primary(tr('Review delivery'),receive,!ready))
}

const movementKinds=localizedLabels({count:'Physical count',transfer:'Transfer',gift:'Gift',waste:'Waste'})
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
  return stack(fold(tr('Record movement or count'),
    pick(tr('Operations'),f.kind,movementKinds,kind=>set(old=>({...old,kind,count:'',target:''}))),
    pick(tr('Source lot'),f.lot,items(lots.map(l=>({id:l.key,name:l.label}))),lot=>set(old=>({...old,lot,count:'',target:'',condition:''}))),
    f.lot&&!lot&&warn(tr('The balance changed. Select the lot again.')),
    lot&&stack(note(tr('Balance · ')+qty(before,{saleUnit:perPiece?'piece':'kg'})+' · '+(conditions[lot.condition]||tr('Condition unknown'))),
      grid(field(tr('Movement date'),f.date,put('date'),{type:'date'}),decimal(perPiece?tr('Quantity in pieces'):tr('Quantity in kg'),f.count,put('count'))),
      observed&&stack(pick(tr('Observed condition'),f.condition,{'':tr('Select'),...conditions},put('condition')),
        note(tr('Saving the count leaves the adjustment pending review.'))),
      transfer&&pick(tr('Transfer destination'),f.target,items(inv.locations.filter(x=>x.id!==lot.locationId)),put('target')),
      field(tr('Movement reference'),f.reference,put('reference')),field(tr('Reason for movement'),f.reason,put('reason')),
      !perPiece&&field(tr('Movement evidence'),f.proof,put('proof')),
      primary(tr('Review entry'),send,!ready))),
    fold(tr('Inventory counts'),
      !inv.pieceCounts.length&&!data.counts.length&&note(tr('No counts yet.')),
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
      row(tr('Before'),perPiece?l.before+tr(' pcs'):qty(l.beforeGrams,{})),row(tr('Observed'),perPiece?l.pieces+tr(' pcs'):qty(l.observedGrams,{})),
      note(conditions[l.condition||l.observedCondition]))),
    applied?note(tr('Adjusted')):changed?warn(tr('The lot changed. Count it again.')):
      stack(field(tr('Reason for adjustment'),f.reason,put('reason')),!perPiece&&field(tr('Adjustment evidence'),f.proof,put('proof')),
        button(tr('Review adjustment'),apply,'',!f.reason?.trim()||!perPiece&&!f.proof?.trim())))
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
  return stack(button(open?tr('Hide sale'):tr('View sale'),()=>show(!open)),
    open&&(sale===null?warn(tr('Could not retrieve this sale.')):!sale?note(tr('Looking up…')):stack(
      row(tr('Shift'),sale.day+(sale.closed_at?tr(' · Closed'):tr(' · Open'))),
      ...sale.lines.map(l=>row(l.name,qty(l.pieces??l.grams,{saleUnit:l.pieces?'piece':'kg'})+' × '+pesos(l.price),pesos(l.amount))),
      sale.original?.document&&h(Original,{ui,id:sale.original.document,purpose:'sale',version:sale.original.revision}),
      h(EditSale,{ui,sale,key:sale.version}),
      ...sale.checks.map(c=>box(row(methods[c.method],pesos(c.expected)),note(tr('Confirmed · ')+pesos(c.verified)),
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
  return stack(s.voided?warn(tr('Voided · ')+s.id):note(tr('Receipt number · ')+s.id),
    ...Object.entries(methods).filter(([k])=>s.payments[k]).map(([k,n])=>row(n,pesos(s.settlement.actual[k]))),
    ...s.events.map(e=>note(operationNames[e.type]+' · '+(e.result.reason||e.result.reference||''))),
    (!s.voided||ui.admin&&link&&!s.original?.order)&&fold(link?tr('Link replacement'):tr('Review sale'),
      !link&&ui.admin&&pick(tr('Sale action'),f.kind,{flag:tr('Flag for review'),move:tr('Change payment method'),
        correct:tr('Adjust actual amount'),cancel:tr('Void incorrect sale')},put('kind')),
      !flag&&s.closed_at&&warn(tr('The shift has closed. The adjustment will be recorded separately.')),
      move&&stack(pick(tr('Original method'),f.from,{'':tr('Select'),...Object.fromEntries(available.filter(([k])=>s.payments[k]))},put('from')),
        pick(tr('Correct method'),f.to,{'':tr('Select'),...Object.fromEntries(available.filter(([k])=>k!==f.from))},put('to')),
        note(tr('This moves the entire payment. Methods with proof or verification are locked.'))),
      correct&&stack(...['cash','card'].filter(k=>s.payments[k]).map(k=>decimal(tr('Actual ')+methods[k].toLowerCase(),f[k],put(k)))),
      cancel&&stack(!link&&warn(tr('Voiding returns stock to its original lots and deducts revenue.')),
        s.day_id&&!s.original?.order&&stack(field(tr('Full replacement receipt number')+(link?'':tr(' · optional')),f.replacement,v=>{select(null);put('replacement')(v)}),
          button(tr('Find replacement'),fetchTarget,'',!uuid(replacement)||replacement===s.id),
          target===false&&warn(tr('Verify that this is another valid sale from the same shift.')),
          target?.id===replacement&&row(tr('Replacement · ')+labelId(target.id),pesos(target.total))),
        toggle(link?tr('I reviewed the replacement'):tr('I confirm the sale was recorded in error'),f.accept,put('accept'))),
      field(tr('Reason for review'),f.reason,put('reason'),{maxLength:200}),
      button(tr('Review sale change'),submit,'',!valid)))
}

function useLines(seed){
  const [rows,set]=useState(()=>seed.map(x=>({...x,key:randomUuid()})))
  const edit=(row,key)=>value=>set(old=>old.map(r=>r.key===row.key?{...r,[key]:value}:r))
  const remove=row=>rows.length>1&&button(tr('Remove'),()=>set(rows.filter(r=>r.key!==row.key)),'text')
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
  return stack(field(tr('Recipe name'),f.name,put('name')),
    ...lines.rows.map(r=>box(grid(pick(tr('Ingredient'),r.id||'',sources,lines.edit(r,'id')),decimal(tr('Ingredient weight in kg'),r.weight,lines.edit(r,'weight'))),lines.remove(r))),
    lines.add(tr('Add ingredient')),row(tr('Total weight'),qty(total,{})),
    grid(pick(tr('Prepared product'),f.output,sources,put('output')),decimal(tr('Yield in kg'),f.yield,put('yield'))),
    note(tr('List each ingredient once. The prepared product needs its own stock source.')),
    h('label',null,tr('Instructions'),h('textarea',{value:f.instructions,onChange:e=>put('instructions')(e.target.value),maxLength:2000,
      rows:4,style:{width:'100%',font:'inherit',background:'transparent',color:'inherit'}})),
    field(tr('Reason for new version'),f.reason,put('reason')),primary(tr('Review recipe'),save,!valid))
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
    return box(pick(tr('Input lot'),r.lot||'',items(lots.filter(l=>!r.source||l.sourceId===r.source).map(l=>({id:l.key,name:l.name}))),input.edit(r,'lot')),
      r.source&&note(sources[r.source]||tr('This source needs a documented opening balance.')),
      decimal(tr('Kilograms used'),r.weight,input.edit(r,'weight')),
      r.lot&&!lot&&warn(tr('The balance changed. Review the lot.')),
      lot&&used.get(r.lot)>Number(lot.grams)&&warn(tr('Quantity exceeds available stock.')),input.remove(r))
  })
  const produced=output.rows.map(r=>{
    const n=units(r.weight,3)
    if(n&&sources[r.source]&&r.source&&r.location&&r.reference?.trim()&&r.condition)outputs.push({id:r.key,sourceId:r.source,
      locationId:r.location,grams:String(n),condition:r.condition,reference:r.reference.trim()})
    return box(pick(tr('Output source'),r.source||'',sources,output.edit(r,'source')),
      grid(field(tr('Output lot'),r.reference,output.edit(r,'reference')),decimal(tr('Kilograms produced'),r.weight,output.edit(r,'weight'))),
      grid(pick(tr('Final location'),r.location||'',locations,output.edit(r,'location')),
        pick(tr('Final condition'),r.condition||'',{'':tr('Select'),...conditions},output.edit(r,'condition'))),output.remove(r))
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
  return stack(field(tr('Production reference'),f.reference,put('reference')),field(tr('Production date'),f.date,put('date'),{type:'date'}),
    note(tr('Check the lots, their opening balances and the actual quantities before confirming.')),...consumed,input.add(tr('Add input')),
    ...produced,output.add(tr('Add output')),
    grid(stat(tr('Inflow'),qty(total(inputs),{})),stat(tr('Outflow'),qty(total(outputs),{}))),
    loss<0?warn(tr('Output weight exceeds input weight.')):row(tr('Calculated waste'),qty(loss,{})),
    loss>0&&field(tr('Reason for waste'),f.loss,put('loss')),
    field(tr('Reason for production'),f.reason,put('reason')),primary(tr('Review production'),save,!valid))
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
        tell(tr('Alerts marked as read.'))
      }else{
        if(!uuid(res.lease)||res.generation!==ui.data.generation||!Array.isArray(res.items))throw Error()
        if(res.items.length)set(res)
        else tell(tr('No alerts available right now.'))
      }
    }catch{tell(tr('Could not check alerts. Refresh your inbox.'))}
    finally{lock.current=false;working(false)}
  }
  return box(title(tr('Business alerts')),h('div',{role:'status'},message),
    !batch?button(tr('Check alerts'),()=>claim(false),'',busy):
      stack(...batch.items.map(i=>row(operationNames[i.kind]||i.kind,note(tr('Receipt number ')+labelId(i.operationId)))),
        button(tr('Mark as read'),()=>claim(true),'',busy),button(tr('Go back without marking'),()=>set(null),'text',busy)))
}

const localStamp=value=>new Date(value).toLocaleString(uiLocale(),{timeZone:'America/Mexico_City'})
function Closures({ui,data}){
  return stack(title(tr('Closings by shift')),note(tr('Times use Central Mexico time. Each closing retains the figures verified at the time.')),
    !data.items.length&&note(tr('No closings on this date.')),
    ...data.items.map(c=>{
      const r=c.reconciliation
      return fold(tr('Closing ')+labelId(c.id)+' · '+localStamp(c.closed_at),
        note(tr('Opening · ')+localStamp(c.opened_at)),row(tr('Opening cash'),pesos(c.opening)),row(tr('Recorded sales'),r.sales),
        ...Object.entries(methods).map(([m,label])=>box(bold(label),row(tr('Expected'),pesos(r.expected[m])),
          row(tr('Verified'),pesos(r.counted[m])),row(tr('Difference'),pesos(r.difference[m])),
          r.explanations?.[m]&&note(r.explanations[m].note))),
        ...(r.checks||[]).map(check=>box(row(methods[check.method],pesos(check.expected)),
          note(tr('At closing · ')+pesos(check.verified)),h(Ticket,{ui,id:check.sale}))),
        ask(ui,tr('closing'),c.id))
    }))
}

function PurchaseNote({ui,n,data}){
  const supplier=data.suppliers.find(s=>s.id===n.supplier_id)
  const payments=data.payments.filter(p=>p.note_id===n.id)
  return fold(n.reference+' · '+pesos(n.balance)+tr(' due'),row(bold(supplier?.name),note(n.issued)),
    n.opening&&note(tr('Opening balance without stock receipt')),
    n.document_id&&h(Original,{ui,purpose:'purchase',id:n.document_id}),
    ...data.lines.filter(l=>l.note_id===n.id).map(l=>row(l.name,
      note(qty(l.pieces??l.received_grams,{saleUnit:l.pieces?'piece':'kg'})),bold(pesos(l.cost)))),
    row('Total',pesos(n.total)),row(tr('Paid'),pesos(n.total-n.balance)),row(tr('Balance'),bold(pesos(n.balance))),
    ...payments.map(p=>box(row(bold(p.reference),pesos(p.amount)),note(methods[p.method]+' · '+localStamp(p.paid_at)))),
    n.balance>0&&h(PaySupplier,{ui,n}),ask(ui,tr('invoice'),n.id))
}

function pagePicker(count,current,show,busy){
  return wrap(...Array.from({length:count},(_,i)=>button(tr('Page ')+(i+1),()=>show(i+1),'',busy||current===i+1)))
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
  return fold(tr('Receipts archived without payment'),note(tr('This search is separate from sales. It covers the 100 most recent documents across all dates.')),
    button(tr('Check recent archives'),load,'',busy),items===null&&warn(tr('Could not verify the archive.')),
    items?.length===0&&note(tr('No archived receipts in this selection.')),
    ...(items||[]).map(d=>box(row(bold(labelId(d.id)),d.ticketDate||tr('No date')),h(Original,{ui,id:d.id,purpose:'archive',version:d.version,key:d.id}))))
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
  return stack(button(image?tr('Hide original'):tr('View original'),()=>image?display(null):open(),'',busy),
    image?.pageCount>1&&pagePicker(image.pageCount,image.slot,open,busy),
    image&&h('img',{alt:paperNames[purpose],src:'data:'+image.mime+';base64,'+image.data,style:{width:'100%',height:'auto'}}),
    error&&warn(tr('Could not retrieve the authorized original for this record.')))
}

// Only fixed labels, product names, business dates, opaque IDs and numerical amounts are exported.
// Quote embedded delimiters. Text also gets a leading apostrophe before a potential spreadsheet formula.
function csvField(value){
  let s=String(value??'').replace(/[\p{Cc}\p{Cf}]+/gu,' ')
  if(typeof value==='string'&&/^\s*[=+\-@＝＋－＠]/u.test(s))s="'"+s
  return '"'+s.replaceAll('"','""')+'"'
}
function salesCsv(data){
  const rows=[[tr('From'),tr('To'),tr('Shift'),tr('Sale'),tr('Product'),tr('Grams'),tr('Pieces'),tr('Unit price MXN'),tr('Amount MXN')]]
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
  return fold(tr('Record cost · ')+lot.reference,
    note(tr('Enter the lot\'s total additional costs. This replaces any existing amount and leaves register balances unchanged.')),
    lot.costReason&&note(tr('Last reason · ')+lot.costReason),
    stale&&warn(tr('The cost changed. Refresh the report.')),
    decimal(tr('Total additional cost'),f.price,put('price')),field(tr('Reason for cost'),f.reason,put('reason'),{maxLength:180}),
    primary(tr('Review lot cost'),()=>ui.prepare('channel.cost',{lot:lot.lot,amount,reason:f.reason.trim()},version?{cost:version}:{}),
      stale||amount===null||f.reason.trim().length<5))
}
function Report({ui,data}){
  const [error,fail]=useState(false)
  function download(){
    if(!ui.admin||!ui.current())return
    try{
      downloadFile(tr('line-items-')+data.from+'-'+data.to+'.csv',salesCsv(data),'text/csv;charset=utf-8')
    }catch{fail(true)}
  }
  return stack(title(tr('Business summary')),note(data.from+' — '+data.to),
    data.product&&note(tr('Sales and payment totals include entire receipts with a match. Weight and piece totals only include matching lines.')),
    grid(stat(tr('Net sales'),pesos(data.total)),stat(tr('Settings'),pesos(data.adjustment)),stat(tr('Current line items'),pesos(data.lineTotal)),
      stat(tr('Weight'),qty(data.grams,{})),stat(tr('Pieces'),data.pieces),stat(tr('Current debt'),pesos(data.currentDebt)),stat(tr('Debt at cutoff'),pesos(data.historicalDebt))),
    ui.admin&&stack(note(tr('The CSV includes current line items in these results. Store it privately.')),
      button(tr('Download line items as CSV'),download,'',!data.lines.length),error&&warn(tr('Could not start the download.'))),
    fold(tr('Payments by method'),...Object.entries(methods).map(([m,label])=>box(row(bold(label),pesos(data.payments[m].actual)),
      row(tr('Allocated'),pesos(data.payments[m].nominal)),row(tr('Difference'),pesos(data.payments[m].delta))))),
    fold(tr('Sales in period · ')+data.tickets.length,...data.tickets.map(t=>box(
      row(t.day+' · '+labelId(t.id),t.voided?tr('Voided'):pesos(t.total)),h(Ticket,{ui,id:t.id})))),
    fold(tr('Cost recovery by lot · ')+data.channels.length,
      note(tr('Shows purchases by weight for this period and cumulative cost recovery. Gross profit requires a reconciled balance and documented additional costs.')),
      ...data.channels.map(r=>box(row(bold(r.name),r.reference),row(tr('Initial cost'),pesos(r.cost)),
        row(tr('Additional cost'),pesos(r.additionalCost)),row(tr('Recovered'),pesos(r.recovered)),
        row(tr('Outstanding'),pesos(r.remainingCost)),row(tr('Gross profit'),pesos(r.grossProfit)),
        r.pending&&note(tr('Awaiting reconciliation')),...r.byRevenue.map(p=>row(p.name,qty(p.grams,{}),pesos(p.amount))),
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
  return stack(box(row(bold(tr('Daily routine')),note(r.settings.enabled?(r.due?tr('Awaiting review'):tr('Active · ')+r.settings.time):tr('Paused'))),
    note(r.day+tr(' · Central Mexico time')),
    r.due?grid(stat(tr('Open shifts'),r.openDays),stat(tr('Pending orders'),r.pendingOrders),stat(tr('Payments to verify'),r.unverified)):
      note(r.settings.enabled?tr('The summary will appear at the scheduled time.'):tr('Enable the routine to view the daily summary.')),
    r.due&&!r.restock.length&&note(r.settings.minimums.length?tr('No outstanding minimums.'):tr('Set minimums to track replenishment.')),
    ...r.restock.map(x=>stack(row(bold(x.name),x.location),
      row(tr('Available'),qty(x.available,{saleUnit:x.unit})),row(tr('Minimum'),qty(x.minimum,{saleUnit:x.unit})),
      x.forecast!=null&&note(tr('Estimated stock coverage of ')+x.forecast.coverageDays+(x.forecast.coverageDays===1?tr(' day'):tr(' days'))+
        tr('. Sales totaled ')+qty(x.forecast.sold,{saleUnit:x.unit})+tr(' in ')+x.forecast.days+tr(' days, from ')+x.forecast.from+tr(' to ')+x.forecast.to+
        tr('. Assumes steady demand without seasonal changes. No orders are placed.')),
      x.available==null&&warn(tr('Check stock before reordering.'))))),
    reports.length>0&&fold(tr('Recent summaries'),...reports.map(({day,summary:s,createdAt,version})=>box(
      row(bold(day),note(tr('Revision ')+version)),note(localStamp(createdAt)),
      row(tr('Open shifts'),s.openDays),row(tr('Pending orders'),s.pendingOrders),row(tr('Payments to verify'),s.unverified),
      row(tr('Suggested restocking'),s.restock),s.lastClose&&stack(bold(tr('Last closing · ')+localStamp(s.lastClose.closed_at)),
        ...Object.entries(methods).map(([k,label])=>row(tr('Difference · ')+label,pesos(s.lastClose.difference?.[k]))),
        button(tr('View closings'),()=>ui.selectQuery('closures')))))),
    fold(tr('Set up routine'),note(tr('View alerts here. No external messages or purchases will be made.')),
      toggle(tr('Enable daily routine'),f.enabled,put('enabled')),field(tr('Local time'),f.time,put('time'),{type:'time',step:60}),
      ...entries.map((x,i)=>h('div',{key:x.key,className:'hc-box'},
        row(bold(tr('Minimum ')+(i+1)),button(tr('Remove minimum'),()=>set(entries.filter(e=>e.key!==x.key)),'text')),
        pick(tr('Tracking unit'),x.unit,{kg:tr('Kilograms'),piece:tr('Pieces')},update(x.key,'unit')),
        pick(x.unit==='kg'?tr('Source to track'):tr('Product to track'),x.itemId,items(x.unit==='kg'?sources:products),update(x.key,'itemId')),
        pick(tr('Location to track'),x.locationId,items(inv.locations),update(x.key,'locationId')),
        decimal(x.unit==='kg'?tr('Minimum in kg'):tr('Minimum in pieces'),x.quantity,update(x.key,'quantity')),
        !minimums[i].minimum&&x.quantity&&warn(x.unit==='kg'?tr('Enter a positive weight in kg with up to three decimal places.'):tr('Enter a positive whole number of pieces.')))),
      button(tr('Add minimum'),()=>set([...entries,{key:randomUuid(),unit:'kg',itemId:'',locationId:'',quantity:''}]),'',entries.length>=100),
      duplicated&&warn(tr('An item appears twice at the same location.')),
      stale&&stack(warn(tr('Another session changed the routine. Reload it before saving.')),button(tr('Load current routine'),ui.reset)),
      primary(tr('Review routine'),()=>ui.prepare('routine.save',{enabled:f.enabled,time:f.time,minimums},{routine:version}),!valid)))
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
  return stack(title(tr('My profile')),note(tr('This changes only your preferences for this business. Language and voice guide the assistant.')),
    field(tr('Assistant name'),f.agentName,put('agentName'),{maxLength:60}),
    grid(pick(tr('Response language'),f.language,{en:'English',es:'Español'},put('language')),
      pick(tr('Personal style'),f.tone,tones,put('tone'))),
    toggle(tr('Use voice when available'),f.voice,put('voice')),
    toggle(tr('Show personal alerts'),f.alerts,put('alerts')),
    pick(tr('Start view'),f.initialView,ui.data.profile.historical?historicalDestinations:destinations,put('initialView')),
    pick(tr('Panel spacing'),f.density,{normal:'Normal',compact:tr('Compact')},put('density')),
    fold(tr('Favorites · ')+f.favorites.length,field(tr('Filter favorites'),search,filter,{type:'search'}),
      ...matches.map(p=>toggle(p.name,f.favorites.includes(p.id),v=>put('favorites')(toggleChoice(f.favorites,p.id,v)))),
      f.favorites.length>50&&warn(tr('Choose up to 50 favorites.'))),
    stale&&stack(warn(tr('The profile changed on another device.')),button(tr('Load current version'),ui.reset)),
    primary(tr('Review preferences'),save,stale||!f.agentName.trim()||f.favorites.length>50))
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
  return fold(tr('Setup revisions'),
    ...ui.data.onboarding.steps.map(s=>row(setupLabels[s.step],note(stepsStatus[s.status]+' · v'+s.version+
      (s.source?' · '+setupSources[s.source]:'')))),
    button(tr('View previous changes'),()=>load(null),'',state.busy),state.error&&warn(tr('History unavailable.')),
    state.history?.length===0&&note(tr('No saved revisions yet.')),
    ...(state.history||[]).map(r=>fold(tr('Revision ')+r.version+' · '+localStamp(r.updatedAt),
      note(setupSources[r.source]+' · '+(ui.data.userId===r.actor?tr('You'):labelId(r.actor))),
      ...Object.entries(r.checkpoint.answers).map(([k,v])=>detail(ui,k,v)))),
    state.next&&button(tr('View more revisions'),()=>load(state.next),'',state.busy))
}

function StockPreview({ui,p}){
  const [value,set]=useState(piece(p)?'1':'0.250')
  const q=quotation([{id:p.id,count:value}],ui.data.checkout)
  return box(row(p.name,pesos(p.price)),decimal(piece(p)?tr('Simulate pieces'):tr('Simulate weight in kg'),value,set),
    q.valid?stack(row(tr('Simulated sale'),pesos(q.total)),row(tr('Resulting balance'),qty(q.lines[0].after,p))):warn(q.lines[0].error),
    note(tr('This simulation leaves stock unchanged.')))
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
  return stack(block('kicker',tr('Practice · ')+(form.sectorLabel||sectors[form.sector])),title(form.name||tr('Your business')),
    note(tr('Stock and payments are simulated. No sales are saved or inventory changed.')),
    step===0&&stack(catalog.length>0&&pick(tr('Practice product'),f.id,items(catalog,tr('Customize example')),put('id')),
      selected?row(p.name,pesos(p.price)+(piece(p)?tr(' / piece'):' / kg')):
        stack(field(tr('Sample name'),f.name,put('name')),
          form.units==='mixed'&&pick(tr('Sample unit'),f.unit,{piece:tr('Piece'),kg:'kg'},put('unit')),
          decimal(tr('Sample price'),f.price,put('price'))),
      row(tr('Simulated balance'),qty(lot.pieces??lot.grams,p)),
      decimal(piece(p)?tr('Practice quantity in pieces'):tr('Practice weight in kg'),f.count,put('count')),
      p.name&&warn(q.lines[0].error),row(tr('Practice total'),bold(pesos(q.total))),
      primary(tr('Practice payment'),()=>{if(form.payments.length===1)assign(form.payments[0]);next(1)},!q.valid||!p.name)),
    step===1&&stack(row(p.name,pesos(q.total)),cash&&note(tr('Practice opening cash · ')+pesos(50000)),
      ...form.payments.map(m=>row(decimal(methods[m]+tr(' (practice)'),f[m],put(m)),
        button(tr('Pay in full by ')+methods[m].toLowerCase(),()=>assign(m),'text'))),
      units(f.cash)>0&&decimal(tr('Practice cash received'),f.received,put('received')),warn(pay.error),
      pay.change>0&&row(tr('Change'),pesos(pay.change)),
      primary(tr('Record practice sale'),()=>next(2),!!pay.error),button(tr('Edit line items'),()=>next(0))),
    step===2&&stack(bold(tr('Practice receipt')),row(tr('Sale'),pesos(q.total)),row(p.name,bold(qty(q.lines[0].after,p))),
      ...form.payments.map(m=>row(methods[m],pesos(pay.payload[m]))),
      cash&&stack(note(tr('Add the cash from the sale to the opening amount of ')+pesos(50000)+tr('. Subtract any change from the cash received.')),
        decimal(tr('Cash at practice close'),f.counted,put('counted')),
        units(f.counted)!=null&&row(tr('Difference'),pesos(units(f.counted)-closing))),
      primary(tr('Finish practice'),()=>next(3),cash&&units(f.counted)!==closing)),
    step===3&&stack(title(tr('Practice closing verified')),cash&&row(tr('Cash'),pesos(closing)),
      (pay.payload.transfer+pay.payload.card)>0&&note(tr('Verify digital payments before marking them as confirmed.')),
      primary(tr('Return to setup'),()=>finish(true))),
    step!==3&&button(tr('Exit practice'),()=>finish(false),'text'))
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
  return fold(tr('Stock movements by source'),
    note(tr('Includes all items that share this stock.')),
    button(tr('View movements'),()=>load(null),'',busy),ledger?.error&&warn(tr('Refresh movements.')),
    ...(ledger?.entries||[]).map(e=>stack(row(e.lotReference,bold(qty(e.deltaGrams,p))),note(localStamp(e.recordedAt)+' · '+e.reason))),
    ledger?.entries?.length===0&&note(tr('No recorded movements.')),
    ledger?.next&&button(tr('View more movements'),()=>load(ledger.next),'',busy))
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
  const header=stock?tr('source,group,kilograms,pieces,date,condition,location,reference'):tr('name,group,unit,price,active,alias,source')
  function template(){
    try{
      downloadFile(stock?tr('stock.csv'):tr('catalog.csv'),'\ufeff'+header+'\r\n','text/csv;charset=utf-8')
    }catch{setProblem(tr('Could not download the template. Copy the headers from the guide into the first row.')) }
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
    setBusy(true);setProblem('');setNotice(tr('Reading the file on this device…'))
    setPreview(null);setProgress(null);setPage(0);filterBy('all');source.current=null
    try{
      if(!/\.(csv|xlsx)$/i.test(file.name)||!file.size||file.size>2*1024*1024){
        setProblem(tr('Choose a CSV or XLSX file containing data, up to 2 MB.'));return
      }
      const bytes=new Uint8Array(await file.arrayBuffer())
      if(!current(key))return
      let raw=''
      for(let i=0;i<bytes.length;i+=16384)raw+=String.fromCharCode(...bytes.subarray(i,i+16384))
      const data={...(stock?{historical}:{}),name:file.name,base64:btoa(raw)}
      const result=await call('preview',data)
      if(!current(key))return
      if(!result?.ok){setProblem(result?.message||tr('Check the file format.'));return}
      if(!result.digest||!Array.isArray(result.rows)||!result.summary)throw Error()
      source.current={...data,digest:result.digest}
      setPreview(result)
      if(result.summary.conflicts)filterBy('conflict')
    }catch{
      if(current(key))setProblem(tr('Could not read the list. Check the store connection and select the file again.'))
    }finally{
      if(current(key)){setBusy(false);setNotice('');job.current=null}
    }
  }
  function stop(){
    if(job.current)job.current.stop=true
    setNotice(tr('Pausing after the current batch…'))
  }
  async function apply(){
    if(!ui.current()||job.current||!source.current||!preview||preview.summary.conflicts)return
    const key=job.current={}
    setBusy(true);setProblem('');setProgress({});setNotice(stock?tr('Importing stock…'):tr('Importing catalog…'))
    try{
      while(current(key)&&!key.stop){
        const r=await call('apply',source.current)
        if(!current(key))return
        if(!r?.ok){
          setProblem(r?.message||tr('Review the list before continuing.'));setNotice('')
          setPreview(null);source.current=null;ui.reload();return
        }
        if(r.done){
          setNotice(stock?(historical?tr('Historical stock imported for practice. The register remains disabled.'):tr('Stock imported. Review balances and prices before selling.')):tr('Catalog imported. Review prices, stock sources and opening counts before selling.'))
          setPreview(null);source.current=null;ui.reload();return
        }
        setProgress({remaining:r.remaining})
        const delay=Math.max(1,Math.min(120,Math.ceil(Number(r.retryAfter)||1)))
        for(let wait=delay;wait>0&&!key.stop&&current(key);wait--){
          setNotice(tr('Resuming automatically in ')+wait+tr(' s. Keep the panel open.'))
          await new Promise(resolve=>setTimeout(resolve,1000))
        }
      }
      if(current(key)){setNotice(tr('Import paused. Saved rows have been kept.'));ui.reload()}
    }catch{
      if(current(key)){setProblem(tr('Import interrupted. Select the same file to review saved rows and resume.'));setNotice('')}
    }finally{
      if(current(key)){setBusy(false);setProgress(null);job.current=null}
    }
  }
  const stats=preview?.summary
  const rows=preview?.rows.filter(r=>filter==='all'||(filter==='conflict'?r.status==='conflict':
    stock?r.condition==='unknown':r.kind==='product'&&r.active&&(r.price==null||r.unit==='kg'&&!r.source)))||[]
  const begin=page*8
  return box(
    bold(stock?tr('Import stock'):tr('Import catalog')),
    stock?note(historical?tr('Historical practice only. Keep the snapshot date and any unverified conditions.'):tr('Use only verified current stock. For an older snapshot, enable historical practice in settings before uploading.')):
    note(tr('Choose an Excel workbook or CSV. Review happens here without sending the file to chat or changing stock.')),
    h('label',{onDragOver:e=>e.preventDefault(),onDrop:e=>{e.preventDefault();e.stopPropagation();readFile(e.dataTransfer.files[0])}},
      tr('Drop a file here or choose one'),
      h('input',{type:'file',accept:'.csv,.xlsx',disabled:busy,'aria-label':stock?tr('Stock file'):tr('Catalog file'),
        onChange:e=>{const f=e.target.files[0];e.target.value='';readFile(f)}})),
    button(stock?tr('Download stock template'):tr('Download catalog template'),template,'text'),
    stock?fold(tr('How to prepare your stock file'),
      note(tr('Use the first Excel sheet or a CSV up to 2 MB and 2,000 rows. Use one row per lot and one opening date per source.')),
      h('code',{style:{whiteSpace:'normal',overflowWrap:'anywhere'}},header),
      note(tr('For kilograms, use the catalog stock source. For pieces, use the product name. Include the group for duplicate names. Fill in just one quantity column.')),
      note(tr('Use YYYY-MM-DD for the date. Include condition (ambient, fresh, chilled or frozen), location and reference. Keep one reference per product sold by the piece and a separate one per bulk lot.')),
      note(tr('Weight example · Grains,,12.350,,2026-04-15,ambient,Warehouse,A-01')),
      note(tr('Piece example · Pencil,Stationery,,24,2026-04-15,ambient,Counter,B-01')),
      note(tr('Include all lots from the same source in one file. After recording opening stock, use Movements to record differences.'))):
    fold(tr('How to prepare your list'),
      note(tr('Use the first sheet, up to 2 MB and 2,000 rows. Use one row per product and these headers in the first row.')),
      h('code',{style:{whiteSpace:'normal',overflowWrap:'anywhere'}},header),
      note(tr('Use kg or piece for the unit, prices in pesos and yes or no for active status. Separate aliases with |. Use the same source for products sold by weight that share stock. Leave unknown prices blank.'))),
    notice&&h('p',{role:'status'},notice),warn(importNotice(problem)),
    progress&&stack(progress.remaining!=null&&note(tr('Pending operations · ')+progress.remaining),
      button(tr('Pause import'),stop)),
    stats&&!busy&&stack(
      bold(source.current?.name),
      grid(stat(tr('Rows'),stats.total),stat(tr('To import'),stats.create),stat(tr('Already present'),stats.existing),stat(tr('Conflicts'),stats.conflicts)),
      stock?grid(stat(tr('Kilograms'),(Number(stats.grams)/1000).toFixed(3)),stat(tr('Pieces'),stats.pieces),stat(tr('Sources'),stats.sources),stat(tr('Condition unknown'),stats.unknown)):
      note(tr('Groups · ')+stats.groups+tr('   Sources · ')+stats.sources+tr('   Inactive · ')+stats.inactive),
      !stock&&note(tr('Missing price · ')+stats.missingPrice+tr('   No explicit link · ')+stats.missingSource),
      pick(stock?tr('Review stock'):tr('Review rows'),filter,{all:tr('All'),conflict:tr('Conflicts'),missing:tr('Missing data')},v=>{filterBy(v);setPage(0)}),
      ...rows.slice(begin,begin+8).map(r=>h('div',{key:r.row,className:'hc-soft'},
        bold(r.row+' · '+(r.name||r.group||r.source||tr('Review'))),
        stock?note([r.grams!=null?(Number(r.grams)/1000).toFixed(3)+' kg':r.pieces!=null?r.pieces+tr(' pieces'):'',r.reference,r.location,conditions[r.condition]||tr('Condition pending'),r.date].filter(Boolean).join(' · ')):
        r.kind==='product'&&note([r.group,r.unit==='piece'?tr('Piece'):'kg',r.price==null?tr('No price'):pesos(Math.round(r.price*100)),r.active?tr('Active'):tr('Inactive'),r.source].filter(Boolean).join(' · ')),
        note(importNotice(r.issue)||({create:tr('New'),existing:tr('Already present'),conflict:tr('Review')}[r.status])))),
      rows.length===0&&note(tr('No rows in this selection.')),
      rows.length>8&&row(button(tr('Previous'),()=>setPage(page-1),'',!page),note((page+1)+tr(' of ')+Math.ceil(rows.length/8)),
        button(tr('Next'),()=>setPage(page+1),'',begin+8>=rows.length)),
      stats.conflicts?warn(tr('Correct conflicting rows and select the file again. Changes cannot be saved while conflicts remain.')):
        note(tr('Only missing data is imported. If you leave during import, select the same list again to continue.')),
      stock&&!stats.conflicts&&!!stats.create&&note(historical?tr('Confirming saves this snapshot only in the practice store.'):tr('Confirm only if these quantities reflect your business\'s opening count.')),
      wrap(primary(stock?tr('Confirm stock'):tr('Confirm import'),apply,!!stats.conflicts||!stats.create),
        button(tr('Discard list'),()=>{source.current=null;setPreview(null);setNotice('');setProblem('')},'text'))))
}

// Only the importer's fixed diagnostic strings are eligible. Preserve names and source rows.
function importNotice(text) {
  if(!text)return text
  const length=/^Enter a valid name of up to (\d+) characters\.$/.exec(text)
  if(length)return tr('Enter a valid name of up to {n} characters.').replace('{n}',length[1])
  const row=/^Row (\d+)\. (.+)$/.exec(text)
  if(row)return tr('Row {n}. ').replace('{n}',row[1])+tr(row[2])
  return tr(text)
}

// Spanish (Mexico). Keys match the English UI, including significant spaces.
function spanishImportMessages() {
  return {
    "The workbook is too large or contains duplicate sheets.": "El libro es demasiado grande o tiene hojas duplicadas.",
    "Unsupported XML. Save a CSV copy with plain values.": "XML no admitido. Guarda una copia CSV con valores simples.",
    "Unhide the first sheet before importing.": "Muestra la primera hoja antes de importar.",
    "Invalid first sheet.": "Primera hoja no válida.",
    "A cell has an invalid reference.": "Hay una celda sin referencia válida.",
    "Check the column order and count.": "Revisa el orden o el número de columnas.",
    "The sheet contains formulas or errors. Paste values only before importing.": "Hay fórmulas o errores en la hoja. Pega solo valores antes de importar.",
    "Invalid Excel text.": "Texto de Excel inválido.",
    "Check the Excel date.": "Revisa la fecha de Excel.",
    "The sheet exceeds the text limit.": "La hoja excede el máximo de texto.",
    "Enter a price in pesos with up to two decimal places and no thousands separators, or leave it blank.": "Indica el precio en pesos sin separador de miles, hasta dos decimales, o déjalo vacío.",
    "Price must be positive. Leave the cell blank if unknown.": "El precio debe ser positivo. Si falta, deja la celda vacía.",
    "Missing product name.": "Falta el nombre del producto.",
    "Products sold by the piece have their own stock. Leave the source blank.": "Las piezas tienen saldo propio. Deja vacío el origen.",
    "Choose kg or piece as the unit.": "Elige kg o pieza como unidad.",
    "Check the unit and price columns.": "Revisa la unidad y las columnas de precio.",
    "Active must be yes or no.": "Activo debe ser sí o no.",
    "Enter up to 20 distinct aliases separated by |.": "Usa hasta 20 alias distintos separados por |.",
    "Enter the count date as YYYY-MM-DD or DD/MM/YYYY.": "Escribe la fecha de conteo como AAAA-MM-DD o DD/MM/AAAA.",
    "Enter a stock source or a product sold by the piece.": "Falta el origen o el producto por pieza.",
    "Fill in either source or product, not both.": "Usa una sola columna para identificar el origen o producto.",
    "Enter one quantity per row in kilograms or pieces.": "Indica kilos o piezas, una sola cantidad por fila.",
    "Enter kilograms with up to three decimal places and no thousands separators.": "Usa kilos sin miles y hasta tres decimales.",
    "Enter a whole number of pieces without thousands separators.": "Indica las piezas enteras sin separador de miles.",
    "Quantity exceeds the limit per lot.": "La cantidad excede el máximo por lote.",
    "Enter a lot reference.": "Indica la referencia del lote.",
    "Use ambient, fresh, chilled or frozen. Only historical weights can have an unknown condition.": "Indica ambiente, fresco, refrigerado o congelado. Solo los kilos históricos admiten condición desconocida.",
    "Confirm the physical location before importing the count.": "Confirma la ubicación física antes de cargar el conteo.",
    "File size must be 2 MB or less.": "El archivo debe pesar hasta 2 MB.",
    "Choose a CSV or XLSX file up to 2 MB.": "Usa un archivo CSV o XLSX de hasta 2 MB.",
    "Use up to 64 columns.": "Se admiten hasta 64 columnas.",
    "Remove duplicate column headers.": "Evita encabezados duplicados.",
    "Include a source or product column.": "Incluye una columna origen o producto.",
    "Include a kilograms or pieces column.": "Incluye una columna de kilos o piezas.",
    "Keep historical and current counts separate.": "No mezcles cortes históricos y actuales.",
    "Import this historical list into a historical practice store.": "Esta lista es histórica. Usa una tienda de ensayo histórico para cargarla.",
    "Include a name or product column.": "Incluye una columna nombre o producto.",
    "Split the file into batches of up to 2,000 rows.": "Divide el archivo en grupos de hasta 2,000 filas.",
    "Extra columns found. Check quotation marks and delimiters.": "Sobran columnas. Revisa las comillas y el separador.",
    "No rows to import.": "No hay filas para importar.",
    "Duplicate row in file.": "Fila repetida en el archivo.",
    "A record with different details already exists. Review it under Products.": "La ficha ya existe con otros datos. Revísala en Productos.",
    "Check the existing product's stock source.": "Comprueba el vínculo del producto existente.",
    "Specify a group to distinguish products.": "Indica el grupo para distinguir productos.",
    "Check the active product and its unit in the catalog.": "Comprueba el producto activo y su unidad en el catálogo.",
    "Enter the shared stock name in the source column and count it only once.": "Usa la columna origen con el nombre del saldo compartido y cuéntalo una sola vez.",
    "Check the previous stock source under Products before importing.": "Revisa el vínculo anterior en Productos antes de importar.",
    "Products have the same name. Create separate stock sources or specify one shared source.": "Hay productos homónimos. Crea orígenes distintos o indica un único origen compartido.",
    "Use one count date and up to 100 lots per source.": "Reúne hasta 100 lotes del mismo origen en una sola fecha de conteo.",
    "Use one count reference per product sold by the piece.": "Para piezas usa una sola referencia de conteo por producto.",
    "Combine pieces with the same location and condition into one row.": "Reúne las piezas de cada ubicación y condición en una sola fila.",
    "Duplicate lot reference for this source.": "Se repite una referencia de lote para el mismo origen.",
    "A different opening balance exists. Check the count under Stock movements.": "Ya hay un saldo inicial distinto. Revisa el conteo en Movimientos antes de continuar.",
    "Importing in batches. Saved data is preserved.": "La carga continúa por lotes. Los datos guardados se conservan.",
    "Review the proposal again.": "Vuelve a revisar la propuesta.",
    "Check the receipt for the piece count.": "Revisa el recibo de las piezas.",
    "Check the receipt for the lots.": "Revisa el recibo de los lotes.",
    "Check the reference before continuing.": "Comprueba el folio antes de continuar.",
    "Saved data is preserved.": "Los datos ya guardados se conservan.",
    "Import verified. Check pending items before continuing.": "Carga comprobada. Revisa los datos pendientes antes de continuar.",
    "Choose a file.": "Elige un archivo.",
    "Choose current count or historical practice.": "Elige conteo actual o ensayo histórico.",
    "Wait one minute before previewing again.": "Espera un minuto antes de preparar otra vista previa.",
    "Only administrators can import data.": "Solo administración puede importar datos.",
    "Enable and save historical practice in the first step before importing.": "Activa y guarda el ensayo histórico en el primer paso antes de importar.",
    "This store uses historical data. Import current counts into an active store.": "Esta tienda es histórica. Usa una tienda operativa para un conteo actual.",
    "Correct the marked rows before importing.": "Corrige las filas marcadas antes de importar.",
    "Review opening counts by source. Existing balances are preserved.": "Revisa el conteo inicial por origen. Se conservan los saldos anteriores.",
    "Review the records. Importing will preserve existing stock and prices.": "Revisa los datos. Se importan fichas, sin cambiar existencias ni precios anteriores.",
    "The file or store changed. Review the list again.": "El archivo o la tienda cambió. Vuelve a revisar la lista.",
    "Resolve conflicts in the list before continuing.": "Hay conflictos. Revisa la lista antes de continuar.",
    "Check your store connection and preview the list again.": "Revisa la conexión con la tienda y vuelve a preparar la lista.",
    "Could not read the list. Use CSV or XLSX with plain values.": "No se pudo leer la lista. Usa CSV o XLSX con valores simples.",
    "Enter a valid name of up to {n} characters.": "Escribe un nombre válido de hasta {n} caracteres.",
    "Row {n}. ": "Fila {n}. ",
    "Check that the stock source fits the business type. Saved data is preserved.": "Comprueba que el origen de las existencias corresponda al giro del negocio. Se conservan los datos guardados.",
    "Could not verify the record. Review the file again to resume without duplicating saved data.": "No se pudo comprobar el registro. Revisa el archivo de nuevo para continuar sin duplicar los datos guardados."
  }
}

function spanishMessages() {
  return {
    ...spanishImportMessages(),
    "   Inactive · ": "   Inactivos · ",
    "   No explicit link · ": "   Sin vínculo explícito · ",
    "   Sources · ": "   Orígenes · ",
    " (practice)": " de ensayo",
    " / piece": " / pieza",
    " Review the links in Products before selling.": " Revisa los vínculos en Productos antes de vender.",
    " day": " día",
    " days": " días",
    " days, from ": " días, del ",
    " due": " por pagar",
    " in ": " en ",
    " in order. The scanner will read all pages.": " en orden. La lectura incluirá todas las páginas.",
    " items use other units. Select Weight and pieces to include them.": " artículos de otras unidades. Elige Peso y piezas para incluirlos.",
    " min ago · ": " min · ",
    " of ": " de ",
    " of 4": " de 4",
    " of the Commerce protocol. Update the service and plugin together.": " del protocolo de Comercio. Actualiza el servicio y el complemento juntos.",
    " on their devices.": " en sus dispositivos.",
    " pcs": " pzas",
    " pending": " pendientes",
    " pieces": " piezas",
    " records": " registros",
    " s. Keep the panel open.": " s. Mantén abierto el panel.",
    " to ": " al ",
    " to start tracking inventory.": " para iniciar el inventario.",
    " · At register": " · En caja",
    " · Central Mexico time": " · Hora del centro de México",
    " · Closed": " · Cerrada",
    " · Lab": " · Laboratorio",
    " · Open": " · Abierta",
    " · Paid": " · Cobrado",
    " · attach": " · adjuntar",
    " · attached": " · adjunto",
    " · negative ": " · negativos ",
    " · optional": " · opcional",
    " · piece": " · pieza",
    " · revision ": " · revisión ",
    " · version ": " · versión ",
    ") without confirming it. ": ") sin confirmarla. ",
    ". Assumes steady demand without seasonal changes. No orders are placed.": ". Supone un ritmo constante, sin estacionalidad. No genera pedidos.",
    ". Look up the product before adding another.": ". Busca su ficha antes de crear otra.",
    ". Narrow your search.": ". Afina la búsqueda.",
    ". Sales totaled ": ". Se vendieron ",
    ". Subtract any change from the cash received.": ". Descuenta el cambio si lo hubo del importe recibido.",
    "A backup failed. Check the drive, free space and key folder.": "Falló una copia. Revisa el disco, el espacio y la carpeta de claves.",
    "A group with this name already exists.": "Ya existe un grupo con ese nombre.",
    "A new chat will open beside the panel. No message will be sent.": "Se abrirá una conversación nueva junto al panel. No se enviará ningún mensaje.",
    "A newer version is available. Reopen the record.": "Hay una versión más reciente. Vuelve a abrir la ficha.",
    "A previous shift is still open.": "Queda una jornada anterior abierta.",
    "A second copy was verified when written. Make sure the drive is available.": "Se verificó otra copia al escribirla. Comprueba que el volumen esté disponible.",
    "A separate stock source will be created.": "Se creará un origen propio.",
    "A shift is already open.": "Ya existe una jornada abierta.",
    "A similar note exists. Check the receipt number and document the difference.": "Hay una nota similar. Comprueba el folio y documenta la diferencia.",
    "A similar scan exists. Check the history before continuing.": "Existe una lectura parecida. Revisa el historial antes de continuar.",
    "Access is tied to the connected Hermes profile. To switch businesses, use the authorized profile for that business.": "El acceso corresponde al perfil conectado de Hermes. Para cambiar de negocio usa su perfil autorizado.",
    "Access will be revoked for ": "Se cerrará el acceso de ",
    "Action": "Acción",
    "Action for ": "Decisión para ",
    "Active": "Activo",
    "Active · ": "Activa · ",
    "Actual ": "Importe real en ",
    "Actual amounts": "Importes reales",
    "Actual card amount after rounding": "Tarjeta real si hubo redondeo",
    "Add a location for your stock count.": "Registra una ubicación para contar lo que tienes.",
    "Add a product to ": "Agrega un producto a ",
    "Add cashier": "Alta de cajero",
    "Add customer": "Alta de cliente",
    "Add from reviewed catalog": "Alta desde catálogo revisado",
    "Add ingredient": "Añadir ingrediente",
    "Add input": "Añadir consumo",
    "Add line item": "Añadir partida",
    "Add minimum": "Añadir mínimo",
    "Add output": "Añadir salida",
    "Add page": "Añadir página",
    "Add page ": "Añade la página ",
    "Add row for review": "Agregar fila para revisión",
    "Add the cash from the sale to the opening amount of ": "Suma el efectivo de la venta al fondo de ",
    "Add the price": "Añade el precio",
    "Add the product and stock in Products using pieces as the unit. Then return to this line and select it.": "Registra la ficha por pieza y sus existencias en Productos. Después vuelve a esta partida para elegirla.",
    "Add to chat": "Añadir al chat",
    "Add to sale": "Añadir a venta",
    "Additional cost": "Costo adicional",
    "Additional lot cost": "Costo adicional del lote",
    "Adjust actual amount": "Ajustar importe real",
    "Adjusted": "Ajustado",
    "Adjustment evidence": "Evidencia del ajuste",
    "Administration": "Administración",
    "Administrators verify digital payments. Bank receipts are kept as private evidence.": "Los importes digitales se comprueban desde administración. Los comprobantes bancarios se guardan como evidencia privada.",
    "After this date, the record will be anonymized and its sales unlinked. Leave blank to keep the record indefinitely.": "Tras esa fecha se anonimiza la ficha y se desvinculan sus ventas. Deja la fecha vacía para conservar la ficha sin vencimiento.",
    "Alert delivery": "Entrega de avisos",
    "Alerts": "Avisos",
    "Alerts are disabled for the business or profile.": "Los avisos están desactivados en el negocio o el perfil.",
    "Alerts marked as read.": "Avisos marcados como vistos.",
    "All": "Todos",
    "All groups": "Todos los grupos",
    "Allocated": "Asignado",
    "Already exists ": "Ya existe ",
    "Already present": "Ya presentes",
    "Amount": "Importe",
    "Amount MXN": "Importe MXN",
    "An alias will be added for this item.": "Se registrará un alias para este artículo.",
    "An item appears twice at the same location.": "Hay un artículo repetido para la misma ubicación.",
    "Another cashier is assigned to this register.": "Esta caja ya tiene otro cajero.",
    "Another device · ": "Otro dispositivo · ",
    "Another session changed the routine. Reload it before saving.": "Otra sesión cambió la rutina. Vuelve a cargar antes de guardar.",
    "Any backup in progress can finish. New transactions will have no automatic backup until you resume.": "La copia en curso podrá terminar. Hasta que reanudes las copias, los nuevos movimientos quedarán sin respaldo automático.",
    "Apply filters": "Aplicar filtros",
    "Apply filters to view results.": "Aplica los filtros para consultar los resultados.",
    "Approval": "Autorización",
    "Approved price": "Precio autorizado",
    "Approved. Review the sale before taking payment.": "Autorización recibida. Revisa la venta antes de cobrar.",
    "Archive a receipt from an earlier date": "Archivar ticket de fecha anterior",
    "Archive receipt without payment": "Archivar ticket sin cobro",
    "Archived receipt": "Ticket archivado",
    "Ask Hermes": "Preguntar a Hermes",
    "Ask about this proposal": "Preguntar por esta propuesta",
    "Ask an administrator to assign one in More → Registers and team.": "Pide una asignación a administración en Más → Cajas y equipo.",
    "Ask an administrator to check your register assignment.": "Pide a administración que revise tu caja asignada.",
    "Assign register": "Asignar caja",
    "Assign to ": "Asignar a ",
    "Assistant": "Asistente",
    "Assistant name": "Nombre del asistente",
    "Associated sales": "Ventas asociadas",
    "At closing · ": "Al cierre · ",
    "At risk": "En riesgo",
    "Automatic backups": "Copias automáticas",
    "Automatic checks will stop. You can still review tasks in the panel.": "Se detendrá la consulta automática. Puedes seguir revisando tus pendientes en el panel.",
    "Available": "Disponible",
    "Avoid charging twice. Look up this attempt to retrieve its result.": "Evita repetir el cobro. Consulta este intento para recuperar el resultado.",
    "Awaiting approval": "Por autorizar",
    "Awaiting reconciliation": "Pendiente de conciliación",
    "Awaiting review": "Revisión pendiente",
    "Back": "Atrás",
    "Backup": "Respaldo",
    "Backups and alerts": "Copias y avisos",
    "Balance": "Saldo",
    "Balance · ": "Saldo · ",
    "Bank transfer": "Transferencia",
    "Bank transfer receipt": "Comprobante de transferencia",
    "Beef": "Res",
    "Before": "Antes",
    "Before restoring a backup, verify it in an isolated environment and compare balances. Use the separate recovery tool to restore it.": "Antes de restaurar una copia, prueba su integridad en un entorno aislado y compara los saldos. La recuperación se gestiona fuera de este panel.",
    "Both devices will share transactions for ": "Los dos dispositivos compartirán las operaciones de ",
    "Brief": "Breves",
    "Bulk": "Granel",
    "Business": "Negocio",
    "Business alerts": "Avisos del negocio",
    "Business details": "Datos del negocio",
    "Business name": "Nombre del negocio",
    "Business settings": "Configuración del negocio",
    "Business summary": "Resumen del negocio",
    "Business type": "Giro",
    "Business type name": "Nombre del giro",
    "Butcher shop": "Carnicería",
    "Calculated waste": "Merma calculada",
    "Calculating checksum…": "Calculando huella…",
    "Cancel": "Cancelar",
    "Cancel edits": "Cancelar edición",
    "Cancel order": "Cancelar pedido",
    "Cancel retake": "Cancelar retoma",
    "Canceled": "Cancelado",
    "Cannot review this proposal. Request a new one.": "La propuesta no se puede revisar. Solicita una nueva.",
    "Card": "Tarjeta",
    "Card and bank payments are awaiting verification.": "Los importes de tarjeta y transferencia quedan por comprobar.",
    "Card difference": "Diferencia de tarjeta",
    "Card receipt": "Voucher de tarjeta",
    "Cash": "Efectivo",
    "Cash at practice close": "Efectivo al cierre de ensayo",
    "Cash counted": "Efectivo contado",
    "Cash difference": "Diferencia de efectivo",
    "Cash in or out": "Entrada o salida",
    "Cash received": "Efectivo recibido",
    "Cash received if change is needed": "Recibido si requiere cambio",
    "Cashier name": "Nombre del cajero",
    "Catalog decision": "Decisión de catálogo",
    "Catalog file": "Archivo del catálogo",
    "Catalog imported. Review prices, stock sources and opening counts before selling.": "Catálogo incorporado. Revisa los precios, los orígenes y el conteo inicial antes de vender.",
    "Catalog row": "Fila de catálogo",
    "Catalog, sales and register alongside your conversation.": "Catálogo, ventas y caja junto a la conversación.",
    "Category": "Categoría",
    "Change": "Cambio",
    "Change payment method": "Cambio de medio",
    "Changing the business type changes how stock is deducted. ": "Cambiar de giro modifica cómo se descuenta el inventario. ",
    "Chat": "Conversación",
    "Check again": "Comprobar de nuevo",
    "Check again · ": "Comprueba otra vez · ",
    "Check alert delivery again.": "Vuelve a comprobar la entrega de avisos.",
    "Check alerts": "Consultar avisos",
    "Check available stock for this lot.": "Revisa el saldo disponible del lote.",
    "Check connection": "Comprobar conexión",
    "Check device status. The support summary excludes names, sales, files and credentials. You choose whether to send it.": "Consulta el estado del equipo. El texto para soporte excluye nombres, ventas, archivos y credenciales. No se envía automáticamente.",
    "Check free space on the image drive.": "Comprueba el espacio de la unidad de imágenes.",
    "Check recent archives": "Consultar archivos recientes",
    "Check services": "Comprobar servicios",
    "Check status": "Consultar estado",
    "Check stock before reordering.": "Verifica el saldo antes de reponer.",
    "Check the actual amount.": "Revisa el importe real.",
    "Check the amount for ": "Revisa el importe de ",
    "Check the amount.": "Revisa el importe.",
    "Check the approved price.": "Comprueba el precio autorizado.",
    "Check the connection and local service. Unanswered requests will be checked when you return.": "Revisa tu conexión y el servicio local. Las operaciones sin respuesta se consultarán al volver.",
    "Check the database connection before entering another record.": "Revisa la conexión con la base antes de intentar otro registro.",
    "Check the date": "Comprueba la fecha",
    "Check the device and cashier access.": "Comprueba el dispositivo y el acceso del cajero.",
    "Check the document date and shift.": "Comprueba la fecha del documento y la jornada.",
    "Check the drive and folder permissions.": "Revisa el disco y los permisos de las carpetas.",
    "Check the file format.": "Revisa el formato del archivo.",
    "Check the image drive before saving originals.": "Comprueba la unidad de imágenes antes de guardar originales.",
    "Check the linked device's connection and review pending tasks again.": "Comprueba la conexión del equipo vinculado y vuelve a revisar pendientes.",
    "Check the lots, their opening balances and the actual quantities before confirming.": "Revisa los lotes, sus saldos iniciales y las cantidades reales antes de confirmar.",
    "Check the scan before selecting products. Preparing the receipt does not record payment.": "Coteja la lectura antes de elegir los productos. Preparar el ticket no registra el cobro.",
    "Check the status to configure automatic backups and alerts.": "Consulta el estado para configurar las copias automáticas y los avisos.",
    "Check the stock level and source.": "Verifica la existencia y el origen.",
    "Check the stock source.": "Revisa el origen de las existencias.",
    "Check when the last backup ran.": "Comprueba cuándo se ejecutó el último respaldo.",
    "Check your connection and refresh the backup status.": "Comprueba la conexión y vuelve a consultar el respaldo.",
    "Checking operation…": "Comprobando la operación…",
    "Checking service…": "Consultando el servicio…",
    "Checking transaction": "Comprobando operación",
    "Checking…": "Comprobando…",
    "Checksum": "Huella",
    "Chicken": "Pollo",
    "Chilled": "Refrigerado",
    "Choose a CSV or XLSX file containing data, up to 2 MB.": "Elige un CSV o XLSX con datos de hasta 2 MB.",
    "Choose a JPEG, PNG or WebP up to 15 MiB.": "Selecciona un JPEG, PNG o WebP de hasta 15 MiB.",
    "Choose a payment method for the full amount.": "Elige un medio para asignarle el total.",
    "Choose a source with an opening count or a product sold by the piece.": "Elige un origen con conteo inicial o un artículo por pieza.",
    "Choose an Excel workbook or CSV. Review happens here without sending the file to chat or changing stock.": "Elige una hoja de Excel o un CSV. Se revisa aquí, sin enviar el archivo al chat ni modificar existencias.",
    "Choose at least one payment method.": "Elige al menos un medio de cobro.",
    "Choose up to 50 favorites.": "Puedes elegir hasta 50 favoritos.",
    "Close register": "Cierre de caja",
    "Close the previous shift first.": "Cierra primero la jornada anterior.",
    "Close the shift before enabling additional registers.": "Cierra la jornada antes de habilitar más cajas.",
    "Close the shift before enabling multiple registers.": "Cierra la jornada antes de habilitar varias cajas.",
    "Closed": "Cerrada",
    "Closing ": "Cierre ",
    "Closings": "Cierres",
    "Closings by shift": "Cierres por jornada",
    "Coffee and bulk goods": "Café y granel",
    "Commerce": "Comercio",
    "Compact": "Compacto",
    "Compare the text with the paper original. Enter the items in the transaction fields.": "Coteja el texto con el papel. Captura las partidas en los campos de la operación.",
    "Complete": "Completa",
    "Complete this field ": "Completa el campo ",
    "Completed": "Completado",
    "Condition": "Condición",
    "Condition at count": "Condición del conteo",
    "Condition pending": "Condición pendiente",
    "Condition unknown": "Sin condición",
    "Confirm change": "Confirmar cambio",
    "Confirm import": "Confirmar importación",
    "Confirm only if these quantities reflect your business's opening count.": "Confirma únicamente si estas cantidades representan el conteo inicial de tu negocio.",
    "Confirm sale": "Confirmar venta",
    "Confirm stock": "Confirmar existencias",
    "Confirm the balance for each stock source separately.": "Confirma por separado el saldo de cada origen.",
    "Confirm the count and condition": "Confirma el conteo y la condición",
    "Confirm · ": "Confirmar · ",
    "Confirmed": "Confirmado",
    "Confirmed · ": "Comprobado · ",
    "Confirming reserves this store for practice. You will need a new store for live operations.": "Al confirmar, esta tienda quedará reservada para ensayos. Para operar necesitarás una tienda nueva.",
    "Confirming saves this snapshot only in the practice store.": "La confirmación guarda el corte solo en este ensayo.",
    "Conflicts": "Conflictos",
    "Connection and recovery": "Conexión y recuperación",
    "Consent": "Consentimiento",
    "Contact": "Contacto",
    "Contact authorized": "Contacto autorizado",
    "Context · ": "Contexto · ",
    "Continue": "Continuar",
    "Continue on this device": "Continuar en este equipo",
    "Continue to payment": "Continuar al cobro",
    "Continuing here will disable the previous link. You will still need to review and confirm.": "Al continuar aquí, el enlace anterior dejará de funcionar. Aún tendrás que revisar y confirmar.",
    "Correct conflicting rows and select the file again. Changes cannot be saved while conflicts remain.": "Corrige las filas en conflicto y vuelve a seleccionar el archivo. No se guardarán cambios mientras haya conflictos.",
    "Correct method": "Medio correcto",
    "Cost": "Costo",
    "Cost recovery by lot · ": "Recuperación por lote · ",
    "Could not check alerts. Refresh your inbox.": "No pudimos comprobar los avisos. Vuelve a consultar la bandeja.",
    "Could not check alerts. Review the task schedule.": "No se pudieron consultar los avisos. Comprueba la rutina de pendientes.",
    "Could not check status. Check your connection and try again.": "No se pudo comprobar el estado. Revisa la conexión y vuelve a intentarlo.",
    "Could not download the record. Refresh and reopen it.": "No se pudo descargar la ficha. Actualiza y vuelve a abrirla.",
    "Could not download the template. Copy the headers from the guide into the first row.": "No se pudo descargar la plantilla. Copia los encabezados de la guía en la primera fila.",
    "Could not read the file. Enter its checksum if you have it.": "No se pudo leer el archivo. Indica la huella si ya la tienes.",
    "Could not read the list. Check the store connection and select the file again.": "No se pudo leer la lista. Verifica tu conexión con la tienda y vuelve a elegir el archivo.",
    "Could not retrieve documents.": "No se pudieron consultar los documentos.",
    "Could not retrieve the authorized original for this record.": "No se pudo recuperar el original autorizado de este registro.",
    "Could not retrieve this sale.": "No pudimos recuperar esta venta.",
    "Could not retrieve this version. Check the document.": "No se pudo recuperar esta versión. Comprueba el documento.",
    "Could not start the download.": "No se pudo iniciar la descarga.",
    "Could not verify access": "No pudimos comprobar el acceso",
    "Could not verify the archive.": "No se pudo comprobar el archivo.",
    "Could not verify the effect. Go back and check the current data.": "No se pudo comprobar el efecto. Vuelve atrás y revisa los datos vigentes.",
    "Could not verify the result. Check the connection to the store.": "No se pudo comprobar el resultado. Revisa la conexión con el negocio.",
    "Count": "Conteo",
    "Count adjustment": "Ajuste por conteo",
    "Count date": "Fecha del conteo",
    "Count location": "Ubicación del conteo",
    "Count of ": "Conteo de ",
    "Count reference": "Referencia del conteo",
    "Count the cash on hand before recording the first sale.": "Cuenta el efectivo disponible antes de registrar la primera venta.",
    "Count the physical stock before taking payment. This step records the count and creates the product.": "Cuenta el saldo físico anterior al cobro. Esta acción registra el conteo y la ficha.",
    "Counter": "Mostrador",
    "Create a group to organize your catalog.": "Crea un grupo para organizar el catálogo.",
    "Create a product for sale from this delivery": "Crear una ficha de venta con esta entrada",
    "Create a product with a unit and price. To sell by weight, link its stock source and enter the balance first.": "Crea una ficha con unidad y precio. Para vender por peso, vincula primero el origen y documenta su saldo.",
    "Create a register for this cashier.": "Crea una caja para este cajero.",
    "Create active product": "Crear ficha activa",
    "Create and verify a backup of the business.": "Genera y verifica un respaldo del negocio.",
    "Create local backup": "Crear copia local",
    "Create new version": "Crear nueva versión",
    "Create product": "Crear ficha",
    "Create product for ": "Crear ficha de ",
    "Create · ": "Crear · ",
    "Current": "Vigente",
    "Current debt": "Deuda actual",
    "Current line items": "Partidas vigentes",
    "Current price of ": "Precio actual de ",
    "Customer name": "Nombre del cliente",
    "Customer record": "Ficha de cliente",
    "Customers": "Clientes",
    "Customize example": "Personalizar ejemplo",
    "Cutting rules and separate stock balances will apply.": "Se aplicarán las reglas de cortes y existencias propias.",
    "Daily routine": "Rutina diaria",
    "Database": "Base de datos",
    "Date": "Fecha",
    "Debt at cutoff": "Deuda al corte",
    "Deduct stock from": "Descontar del origen",
    "Delayed": "Con retraso",
    "Deliver": "Entregar",
    "Delivered": "Entregado",
    "Describe a sale in chat": "Explicar una venta en el chat",
    "Describe it in chat or fill in the form. If you need to stop, save your progress before leaving.": "Puedes explicarlo en el chat o completar la ficha. Si interrumpes el alta, guarda tu avance antes de salir.",
    "Desktop": "Escritorio",
    "Destination": "Destino",
    "Detailed": "Con detalle",
    "Difference": "Diferencia",
    "Difference · ": "Diferencia · ",
    "Disabled": "Inactivos",
    "Discard edits and open the current review": "Descartar edición y abrir revisión vigente",
    "Discard image": "Descartar imagen",
    "Discard list": "Descartar lista",
    "Dismiss suggestion": "Descartar sugerencia",
    "Dismissed": "Descartado",
    "Do you grind coffee from the same sack or prepare bags in advance?": "¿Mueles café del mismo costal o preparas las bolsas por adelantado?",
    "Do you sell each item separately or offer several sizes of the same product?": "¿Vendes cada artículo por separado o varias presentaciones del mismo producto?",
    "Do you stock cuts separately or break down larger cuts to order?": "¿Vendes cortes con saldo propio o los obtienes al despiece?",
    "Document": "Documento",
    "Document ": "Documento ",
    "Documented opening count": "Conteo inicial documentado",
    "Download catalog template": "Descargar plantilla de catálogo",
    "Download customer JSON": "Descargar ficha JSON",
    "Download line items as CSV": "Descargar partidas CSV",
    "Download stock template": "Descargar plantilla de existencias",
    "Drop a file here or choose one": "Arrastra aquí o selecciona un archivo",
    "Each active cashier needs a register.": "Necesitas una caja por cajero activo.",
    "Each bulk product will need an explicit stock source.": "Cada producto a granel deberá tener un origen vinculado de forma explícita.",
    "Each line needs a positive cost.": "Cada partida necesita un costo positivo.",
    "Edit business": "Editar negocio",
    "Edit line items": "Editar partidas",
    "Edit product": "Editar producto",
    "Edit proposal": "Editar propuesta",
    "Enable alerts": "Activar avisos",
    "Enable daily routine": "Activar rutina diaria",
    "Enable encrypted backups": "Activar copias cifradas",
    "Enable historical practice": "Activar ensayo histórico",
    "Enable the routine to view the daily summary.": "Activa la rutina para consultar el resumen diario.",
    "Enabled": "Activas",
    "Encrypted backup folder": "Carpeta de copias cifradas",
    "English": "Inglés",
    "Enter a name": "Escribe un nombre",
    "Enter a positive amount.": "Indica un importe positivo.",
    "Enter a positive weight in kg with up to three decimal places.": "Usa kilos positivos con hasta tres decimales.",
    "Enter a positive whole number of pieces.": "Usa piezas enteras positivas.",
    "Enter a valid date range.": "Indica un intervalo válido.",
    "Enter a whole number of items.": "Indica piezas enteras.",
    "Enter items manually while the scanner recovers.": "Introduce las partidas a mano mientras se recupera el lector.",
    "Enter manually": "Usa entrada manual",
    "Enter the cash received.": "Indica cuánto efectivo recibiste.",
    "Enter the lot's total additional costs. This replaces any existing amount and leaves register balances unchanged.": "Indica el total de costos adicionales del lote. Si ya hay un monto, este lo sustituye. No genera un movimiento de caja.",
    "Enter the physical count without recording a purchase or debt.": "Registra el conteo físico sin generar una compra ni una deuda.",
    "Enter the weight in kg with up to three decimal places.": "Indica kg, hasta tres decimales.",
    "Enter two different full paths starting with /.": "Indica dos rutas completas distintas que empiecen por /.",
    "Errors": "Con errores",
    "Estimated stock coverage of ": "Cobertura estimada de ",
    "Evidence": "Evidencia",
    "Example sale": "Ejemplo de venta",
    "Example sale · optional": "Ejemplo de venta · opcional",
    "Exit practice": "Salir del ensayo",
    "Expected": "Esperado",
    "Expected amounts": "Importes esperados",
    "Expected · ": "Esperado · ",
    "Expires at ": "Vence a las ",
    "Explain each closing discrepancy.": "Explica cada diferencia de cierre.",
    "Explain this proposal for ": "Explica esta propuesta de ",
    "Failed alerts · ": "Avisos con errores · ",
    "Favorite · ": "Favorito · ",
    "Favorites": "Favoritos",
    "Favorites · ": "Favoritos · ",
    "File SHA-256": "SHA-256 del archivo",
    "Filter favorites": "Filtrar favoritos",
    "Final condition": "Estado final",
    "Final location": "Ubicación final",
    "Find a note or payment": "Buscar nota o abono",
    "Find a product or alias": "Buscar producto o alias",
    "Find customer": "Buscar cliente",
    "Find replacement": "Buscar sustitución",
    "Find saved documents": "Buscar documentos guardados",
    "Finish or save the current sale before opening this receipt.": "Termina o guarda tu venta antes de abrir este ticket.",
    "Finish practice": "Cerrar ensayo",
    "Fit image": "Ajustar imagen",
    "Flag for review": "Señalar para revisión",
    "For kilograms, use the catalog stock source. For pieces, use the product name. Include the group for duplicate names. Fill in just one quantity column.": "Usa el origen del catálogo para kilos o el nombre del producto para piezas. Indica el grupo si hay nombres repetidos. Llena solo una de las dos cantidades.",
    "Free space": "Espacio libre",
    "Fresh": "Fresco",
    "From": "Desde",
    "Frozen": "Congelado",
    "Full replacement receipt number": "Folio completo de sustitución",
    "Gift": "Regalo",
    "Go back without confirming": "Volver sin confirmar",
    "Go back without marking": "Volver sin marcar",
    "Go to reviewed total": "Ir al total revisado",
    "Grams": "Gramos",
    "Gross profit": "Utilidad bruta",
    "Group": "Grupo",
    "Group to edit": "Grupo a modificar",
    "Groups · ": "Grupos · ",
    "Half carcass": "Media canal",
    "Hardware store, stationery shop, florist…": "Ferretería, papelería, floristería…",
    "Hermes responses": "Respuestas de Hermes",
    "Hide original": "Ocultar original",
    "Hide sale": "Ocultar venta",
    "Historical balance": "Saldo histórico",
    "Historical inventory": "Inventario histórico",
    "Historical practice": "Ensayo histórico",
    "Historical practice complete": "Ensayo histórico completado",
    "Historical practice mode disables register activity, sales and live transactions.": "En un ensayo histórico la caja, las ventas y los movimientos reales están desactivados.",
    "Historical practice mode is permanent. You will need another store to open a register and sell.": "Activarás el ensayo histórico de forma permanente. Para abrir caja y vender necesitarás otra tienda.",
    "Historical practice only. Keep the snapshot date and any unverified conditions.": "Solo ensayo histórico. Conserva la fecha del corte y las condiciones pendientes.",
    "Historical practice · Register disabled": "Ensayo histórico · Caja desactivada",
    "Historical stock imported for practice. The register remains disabled.": "Inventario histórico incorporado al ensayo. La caja sigue desactivada.",
    "History": "Historial",
    "History unavailable.": "Historial no disponible.",
    "Home": "Inicio",
    "How sales affect stock": "Cómo se descuenta el producto",
    "How to prepare your list": "Cómo preparar la lista",
    "How to prepare your stock file": "Cómo preparar las existencias",
    "How you work": "Tu manera de trabajar",
    "I checked the document date and shift": "Revisé la fecha del documento y la jornada",
    "I confirm the pending rounding adjustments": "Confirmo los redondeos pendientes",
    "I confirm the sale was recorded in error": "Confirmo que la venta fue registrada por error",
    "I confirmed the previous piece count was zero": "Confirmé que antes había cero piezas",
    "I confirmed the previous weight was zero": "Confirmé que antes había cero kilos",
    "I reviewed the replacement": "Revisé la sustitución",
    "I verified this is a separate sale": "Comprobé que es una venta distinta",
    "If no cash was paid, leave the received amount at zero.": "Sin pago en efectivo, deja el importe recibido en cero.",
    "Import catalog": "Importar catálogo",
    "Import historical lots before finishing setup.": "Importa los lotes históricos antes de finalizar el ensayo.",
    "Import interrupted. Select the same file to review saved rows and resume.": "Se interrumpió la carga. Vuelve a seleccionar el mismo archivo para revisar lo guardado y reanudar.",
    "Import paused. Saved rows have been kept.": "Importación pausada. Las filas guardadas se conservan.",
    "Import stock": "Importar existencias",
    "Import your catalog or open Products to add your first item.": "Importa tu catálogo o abre Productos para crear el primer artículo.",
    "Imported": "Integrado",
    "Importing catalog…": "Incorporando el catálogo…",
    "Importing stock…": "Incorporando existencias…",
    "In Products, check the price, stock source link and verified balance of at least one item for the selected business type and unit.": "Revisa en Productos el precio, el vínculo de origen y el saldo comprobado de al menos un artículo del giro y unidad elegidos.",
    "In preparation": "En preparación",
    "In progress": "En curso",
    "In the store": "En el negocio",
    "Inactive": "Inactivo",
    "Include all lots from the same source in one file. After recording opening stock, use Movements to record differences.": "Incluye todos los lotes del mismo origen en un archivo. Una vez abierta la existencia, usa Movimientos para registrar diferencias.",
    "Include only this document, without bank receipts or third-party data. Review the image before saving.": "Solo este documento, sin comprobantes bancarios ni datos de terceros. Revisa la imagen antes de guardarla.",
    "Includes all items that share this stock.": "Incluye todos los artículos que comparten estas existencias.",
    "Includes the saved record and linked sales. Keep the file in a private place.": "Incluye la ficha guardada y sus ventas vinculadas. Guarda el archivo en un lugar privado.",
    "Incompatible version": "Versión incompatible",
    "Index": "Índice",
    "Inflow": "Entrada",
    "Ingredient": "Ingrediente",
    "Ingredient weight in kg": "Kilos del ingrediente",
    "Ingredients": "Ingredientes",
    "Initial cost": "Costo inicial",
    "Input lot": "Lote consumido",
    "Inputs": "Entradas",
    "Instructions": "Instrucciones",
    "Insufficient balance.": "No queda saldo suficiente.",
    "Insufficient stock.": "Existencia insuficiente.",
    "Internal reminder": "Recordatorio interno",
    "Inventory": "Inventario",
    "Inventory counts": "Conteos de inventario",
    "Invite a cashier": "Invitar a un cajero",
    "Invoice supplier": "Proveedor de la nota",
    "Invoice total": "Total de la nota",
    "Issue date": "Fecha de emisión",
    "Item": "Artículo",
    "Item active in list": "Artículo activo en la lista",
    "Item received": "Artículo recibido",
    "Items in this group will display the new name. Check stock sources if the group identifies a species.": "Los artículos del grupo mostrarán el nuevo nombre. Revisa los orígenes si el grupo identifica una especie.",
    "Key and receipt folder": "Carpeta de claves y comprobantes",
    "Kilogram": "Kilogramo",
    "Kilograms": "Kilos",
    "Kilograms before sale": "Kilos antes de vender",
    "Kilograms counted": "Kilos contados",
    "Kilograms produced": "Kilos producidos",
    "Kilograms received": "Kilos recibidos",
    "Kilograms used": "Kilos consumidos",
    "Language": "Idioma",
    "Language changed for this session only.": "El idioma solo se cambió para esta sesión.",
    "Last backup ": "Hace ",
    "Last close": "Último cierre",
    "Last closing · ": "Último cierre · ",
    "Last reason · ": "Último motivo · ",
    "Latest alert": "Último aviso",
    "Leave card or transfer blank until verified. Enter 0 only if you confirmed the amount.": "Deja tarjeta o transferencia en blanco si falta comprobar. Escribe 0 solo si lo verificaste.",
    "Leave receipt": "Dejar ticket",
    "Less than 1 GiB remains. Make room for the next images.": "Queda menos de 1 GiB. Asegura espacio para las próximas capturas.",
    "Line cost ": "Costo de partida ",
    "Line item": "Partida",
    "Line item ": "Partida ",
    "Line item approval": "Autorización de partida",
    "Line item cost": "Costo de la partida",
    "Line item group": "Grupo de la partida",
    "Line items": "Partidas",
    "Link a stock source": "Vincula un origen",
    "Link and keep current price": "Vincular sin cambiar precio",
    "Link another device": "Vincular otro dispositivo",
    "Link different sizes to the same source in Products to share one stock balance.": "Vincula las presentaciones al mismo origen en Productos. El saldo se comparte.",
    "Link replacement": "Vincular sustitución",
    "Link sale": "Asociar venta",
    "Link stock": "Vincular existencias",
    "Link to": "Vincular con",
    "List checksum": "Huella de la lista",
    "List each ingredient once. The prepared product needs its own stock source.": "Cada ingrediente debe aparecer una vez. El preparado requiere su propio origen de existencias.",
    "List name": "Nombre de la lista",
    "Load changes": "Cargar cambios",
    "Load current routine": "Cargar rutina actual",
    "Load current version": "Cargar versión actual",
    "Loading saved settings…": "Cargando la configuración guardada…",
    "Local alerts": "Avisos locales",
    "Local device · connected": "Equipo local · conectado",
    "Local scanner": "Lector local",
    "Local time": "Hora local",
    "Location": "Ubicación",
    "Location to track": "Ubicación a vigilar",
    "Look up": "Consultar",
    "Look up ": "Consulta ",
    "Looking up…": "Consultando…",
    "Lot": "Lote",
    "Lots": "Lotes",
    "Lots with no documented condition · ": "Lotes sin condición documentada · ",
    "Low disk space": "Espacio bajo",
    "Main": "Principal",
    "Make sure the business service is running.": "Comprueba que el servicio del negocio esté abierto.",
    "Make sure the evidence and its reference belong to a single transaction.": "Comprueba que la evidencia y su referencia correspondan a una sola operación.",
    "Make sure you have another verified backup off this computer.": "Comprueba que exista otra copia verificada fuera de este equipo.",
    "Manage permissions and registers in More. Set personal preferences separately.": "Los permisos y las cajas se administran en Más. Las preferencias personales se eligen por separado.",
    "Manager": "Responsable",
    "Manual sale": "Venta manual",
    "Mark as read": "Marcar vistos",
    "Method": "Medio",
    "Methods": "Medios",
    "Mexican pesos · 1 g precision and whole pieces · Central Mexico time.": "Pesos mexicanos · precisión de 1 g y una pieza entera · jornada del centro de México.",
    "Minimum": "Mínimo",
    "Minimum ": "Mínimo ",
    "Minimum in kg": "Mínimo en kilos",
    "Minimum in pieces": "Mínimo en piezas",
    "Minimums by location": "Mínimos por ubicación",
    "Missing": "Ausente",
    "Missing data": "Datos pendientes",
    "Missing price · ": "Sin precio · ",
    "More": "Más",
    "More sales on the next page.": "Hay más ventas en la página siguiente.",
    "Movement by weight": "Movimiento por peso",
    "Movement date": "Fecha del movimiento",
    "Movement evidence": "Evidencia del movimiento",
    "Movement reference": "Referencia del movimiento",
    "Movements": "Movimientos",
    "My business": "Mi negocio",
    "My preferences": "Mis preferencias",
    "My profile": "Mi perfil",
    "Name": "Nombre",
    "Name in list": "Nombre en la lista",
    "Name shown on receipts": "Nombre que aparece en tus tickets",
    "Needs review": "Por revisar",
    "Net cash after rounding": "Efectivo neto si hubo redondeo",
    "Net sales": "Venta neta",
    "New": "Nuevo",
    "New customer": "Nuevo cliente",
    "New group": "Nuevo grupo",
    "New group name": "Nuevo nombre del grupo",
    "New location": "Nueva ubicación",
    "New product": "Nuevo producto",
    "New recipe": "Nueva receta",
    "New register": "Nueva caja",
    "New sale": "Nueva venta",
    "New source": "Nuevo origen",
    "New source name": "Nombre de origen nuevo",
    "New source with opening count": "Nuevo origen con conteo previo",
    "New stock source by weight": "Nuevo origen por peso",
    "New supplier": "Nuevo proveedor",
    "New total": "Nuevo total",
    "Next": "Siguientes",
    "Next page": "Página siguiente",
    "No active products yet.": "Aún no hay productos activos.",
    "No alerts available right now.": "Sin avisos disponibles en este momento.",
    "No alerts found.": "Sin avisos en esta comprobación.",
    "No archived receipts in this selection.": "Sin tickets archivados en esta selección.",
    "No backup": "Sin respaldo",
    "No closings on this date.": "Sin cierres para esta fecha.",
    "No counts yet.": "Aún no hay conteos.",
    "No data": "Sin datos",
    "No date": "Sin fecha",
    "No documents of this type available.": "No hay documentos disponibles de este tipo.",
    "No historical lots yet.": "Aún no hay lotes históricos.",
    "No linked sales.": "Sin ventas vinculadas.",
    "No matches in the list.": "Sin coincidencias en la lista.",
    "No matches. Check your products or add a new one.": "Sin coincidencias. Revisa los productos o crea una ficha.",
    "No matching records yet.": "Todavía no hay registros en esta consulta.",
    "No outstanding minimums.": "No hay mínimos pendientes.",
    "No pending proposals.": "Sin propuestas pendientes.",
    "No permission to contact": "Sin permiso de contacto",
    "No price": "Sin precio",
    "No product": "Sin producto",
    "No products use this unit.": "No hay productos con esa unidad.",
    "No receipt number": "Sin folio",
    "No receipt yet. We kept the same proposal for review.": "Aún no hay recibo. Conservamos la misma propuesta para revisar.",
    "No record of a backup on another drive.": "Sin constancia de copia en otra unidad.",
    "No recorded movements.": "Sin movimientos registrados.",
    "No register assigned": "Sin caja asignada",
    "No rows in this selection.": "No hay filas en esta selección.",
    "No sales on this date.": "Sin ventas en esta fecha.",
    "No saved revisions yet.": "Aún no hay revisiones guardadas.",
    "No shift": "Sin jornada",
    "No storage": "Almacenamiento no disponible",
    "No suppliers yet.": "Aún no hay proveedores.",
    "No text found.": "No se obtuvo texto.",
    "None": "Ninguno",
    "Not configured": "Sin configurar",
    "Not counted": "Por contar",
    "Note": "Nota",
    "Notes": "Observaciones",
    "Notify me about pending tasks": "Quiero avisos de pendientes",
    "Observed": "Observado",
    "Observed condition": "Estado observado",
    "Offline": "Sin conexión",
    "On this device": "En este equipo",
    "Only missing data is imported. If you leave during import, select the same list again to continue.": "Solo se incorporan los datos que faltan. Si sales durante la carga, vuelve a elegir la misma lista para continuar.",
    "Only the transaction type and reference will be added to the current chat.": "Al preguntar se inserta solo el tipo de operación y su referencia en el chat actual.",
    "Open Commerce": "Abrir Comercio",
    "Open my business": "Abrir mi negocio",
    "Open receipt ": "Abrir ticket ",
    "Open register": "Apertura de caja",
    "Open shifts": "Jornadas abiertas",
    "Open your business": "Abre tu negocio",
    "Open · ": "Abierta · ",
    "Opening Products saves your progress. Select an item to edit its price, link stock or enter an opening count.": "Al abrir Productos se guarda tu avance. Selecciona una ficha para editar su precio, vincular existencias o registrar el conteo inicial.",
    "Opening balance without stock receipt": "Saldo inicial sin entrada de existencias",
    "Opening cash": "Fondo inicial",
    "Opening cash counted": "Fondo contado",
    "Opening count": "Conteo inicial",
    "Opening counts are separate from purchases and debts. Unit settings guide setup and leave all products available.": "Los conteos iniciales son independientes de las compras y deudas. La selección de unidades orienta esta guía y no desactiva fichas.",
    "Opening date · leave blank for all": "Fecha de apertura · vacía para todas",
    "Opening debt": "Deuda inicial",
    "Opening piece count": "Apertura por piezas",
    "Opening stock": "Existencia inicial",
    "Opening your business…": "Abriendo tu negocio…",
    "Opening · ": "Apertura · ",
    "Operations": "Operación",
    "Optional": "Opcional",
    "Order": "Pedido",
    "Order reference": "Referencia del pedido",
    "Orders": "Pedidos",
    "Original method": "Medio original",
    "Other": "Compacto",
    "Other business type": "Otro giro",
    "Other names": "Otros nombres",
    "Other names, separated by commas": "Otros nombres, separados por coma",
    "Other or not applicable": "Otra o no aplica",
    "Out of date": "Desactualizado",
    "Outflow": "Salida",
    "Output lot": "Lote producido",
    "Output source": "Origen de salida",
    "Output weight exceeds input weight.": "El peso de salida excede al de entrada.",
    "Outputs": "Salidas",
    "Outstanding": "Por recuperar",
    "Overdue reminders": "Recordatorios vencidos",
    "Overpaid by ": "Sobran ",
    "Package size": "Presentación",
    "Page ": "Página ",
    "Paid": "Pagado",
    "Panel language": "Idioma del panel",
    "Panel spacing": "Espaciado del panel",
    "Paste the backup drive path": "Pega la ruta del disco de respaldo",
    "Paste the key folder path": "Pega la ruta de la carpeta de claves",
    "Pause alerts": "Pausar avisos",
    "Pause backups": "Pausar copias",
    "Pause import": "Pausar importación",
    "Paused": "En pausa",
    "Pausing after the current batch…": "Pausando al terminar el lote en curso…",
    "Pay in full by ": "Todo en ",
    "Payment": "Abono",
    "Payment checks · ": "Comprobaciones · ",
    "Payment method": "Medio de pago",
    "Payment reference": "Referencia del pago",
    "Payment verification": "Comprobación de pago",
    "Payments by method": "Cobros por medio",
    "Payments to verify": "Pagos por comprobar",
    "Pending": "Pendiente",
    "Pending operations · ": "Operaciones pendientes · ",
    "Pending orders": "Pedidos pendientes",
    "Pending receipt": "Ticket pendiente",
    "Pending rounding adjustment": "Redondeo pendiente",
    "Pending rows · ": "Filas pendientes · ",
    "Pending sales": "Ventas pendientes",
    "Person": "Persona",
    "Personal preferences": "Preferencias personales",
    "Personal style": "Estilo personal",
    "Phone": "Teléfono",
    "Photo or file · up to 15 MiB": "Foto o archivo · hasta 15 MiB",
    "Physical count": "Conteo físico",
    "Physical count before the sale": "Conteo físico anterior a la venta",
    "Piece": "Pieza",
    "Piece count": "Conteo de piezas",
    "Piece example · Pencil,Stationery,,24,2026-04-15,ambient,Counter,B-01": "Ejemplo por piezas · Lápiz,Útiles,,24,2026-04-15,ambiente,Mostrador,B-01",
    "Piece movement": "Movimiento de piezas",
    "Pieces": "Piezas",
    "Pieces counted": "Piezas contadas",
    "Pieces only": "Solo piezas",
    "Pieces received": "Piezas recibidas",
    "Pin": "Fijar",
    "Pork": "Cerdo",
    "Possible duplicate. Check the history before continuing.": "Posible repetición. Comprueba el historial antes de continuar.",
    "Practice": "Ensayo",
    "Practice a sale": "Ensayar venta",
    "Practice cash received": "Recibido de ensayo",
    "Practice closing verified": "Cierre de ensayo comprobado",
    "Practice completed": "Ensayo realizado",
    "Practice opening cash · ": "Fondo inicial de ensayo · ",
    "Practice payment": "Ensayar cobro",
    "Practice product": "Producto de ensayo",
    "Practice quantity in pieces": "Piezas de ensayo",
    "Practice receipt": "Recibo de ensayo",
    "Practice total": "Total de ensayo",
    "Practice weight in kg": "Kg de ensayo",
    "Practice with an example": "Practicar con un ejemplo",
    "Practice with historical inventory": "Ensayar con inventario histórico",
    "Practice · ": "Ensayo · ",
    "Preferred voice": "Voz preferida",
    "Preparation": "Preparación",
    "Prepare": "Preparar",
    "Prepare recipe": "Preparar receta",
    "Prepare scanned receipt": "Preparar ticket leído",
    "Prepared in advance": "Preparación previa",
    "Prepared product": "Producto preparado",
    "Previous": "Anteriores",
    "Previous catalog": "Catálogo anterior",
    "Previous key": "Clave anterior",
    "Previous list": "Lista anterior",
    "Previous page": "Página anterior",
    "Previous price per kg": "Precio anterior por kg",
    "Previous price per kg · optional": "Precio anterior por kg · opcional",
    "Previous register": "Caja anterior",
    "Previous versions": "Versiones anteriores",
    "Price": "Precio",
    "Price approval required.": "Requiere autorización de precio.",
    "Price missing.": "Falta precio.",
    "Price per ": "Precio por ",
    "Price per kg": "Precio por kg",
    "Price per piece": "Precio por pieza",
    "Private customer export": "Copia privada del cliente",
    "Private images": "Imágenes privadas",
    "Private proof of this payment. It stays out of the scanner and chat.": "Evidencia privada de este pago. No se envía al lector ni a la conversación.",
    "Processing document…": "Procesando documento…",
    "Product": "Producto",
    "Product for report": "Producto del informe",
    "Product group": "Grupo para la ficha",
    "Product name": "Nombre del producto",
    "Product name for sales": "Nombre de venta",
    "Product or alias": "Producto o alias",
    "Product price per kg": "Precio de la ficha por kg",
    "Product price · optional": "Precio de la ficha · opcional",
    "Product stock source": "Origen del producto",
    "Product to track": "Producto a vigilar",
    "Production": "Producción",
    "Production date": "Fecha de producción",
    "Production reference": "Folio de producción",
    "Products": "Productos",
    "Products and stock": "Productos y saldos",
    "Products linked to the same source share stock.": "Los productos vinculados al mismo origen comparten el saldo.",
    "Proof of payment": "Comprobantes",
    "Proposal": "Propuesta",
    "Proposed amount": "Importe propuesto",
    "Proposed opening cash": "Fondo propuesto",
    "Proposed price per kg": "Precio propuesto por kg",
    "Proposed price per piece": "Precio propuesto por pieza",
    "Proposed reason": "Motivo propuesto",
    "Proposed reference": "Referencia propuesta",
    "Public code": "Código público",
    "Public code of the other device": "Código público del otro dispositivo",
    "Purchase invoice": "Nota de compra",
    "Purchases": "Compras",
    "Quantity": "Cantidad",
    "Quantity exceeds available stock.": "La cantidad supera el saldo.",
    "Quantity in kg": "Cantidad en kilos",
    "Quantity in pieces": "Cantidad en piezas",
    "Quarter carcass": "Cuarto de canal",
    "Read latest alert": "Leer último aviso",
    "Reading the file on this device…": "Leyendo el archivo en este equipo…",
    "Reason": "Motivo",
    "Reason for adjustment": "Motivo del ajuste",
    "Reason for cost": "Motivo del costo",
    "Reason for difference": "Motivo de la diferencia",
    "Reason for linking": "Motivo del vínculo",
    "Reason for match": "Motivo de coincidencia",
    "Reason for movement": "Motivo del movimiento",
    "Reason for new version": "Motivo de la versión",
    "Reason for production": "Motivo de producción",
    "Reason for review": "Motivo de revisión",
    "Reason for waste": "Motivo de merma",
    "Reason · ": "Motivo · ",
    "Reasons": "Motivos",
    "Receipt ": "Ticket ",
    "Receipt number": "Folio",
    "Receipt number ": "Folio ",
    "Receipt number · ": "Folio · ",
    "Receipt number, reference or product": "Folio, referencia o producto",
    "Receipt review": "Revisión de ticket",
    "Receipts archived without payment": "Tickets archivados sin cobro",
    "Receive purchase": "Recibir compra",
    "Receive purchase or record prior debt": "Recibir compra o deuda anterior",
    "Received": "Recibido",
    "Received from customer": "Recibido del cliente",
    "Recent backup": "Respaldo reciente",
    "Recent summaries": "Resúmenes recientes",
    "Recipe": "Receta",
    "Recipe name": "Nombre de receta",
    "Recipe version": "Versión de receta",
    "Recipes": "Recetas",
    "Reconcile and close": "Conciliar y cerrar",
    "Reconnect the second drive and verify the backup.": "Reconecta la segunda unidad y verifica la copia.",
    "Record confirmed": "Registro confirmado",
    "Record cost · ": "Documentar costo · ",
    "Record inputs and yield in Production first. Sales deduct the prepared product.": "En Producción registra primero insumos y rendimiento. Al vender se descuenta el preparado.",
    "Record movement or count": "Registrar movimiento o conteo",
    "Record not found.": "No se encontró ese registro.",
    "Record practice sale": "Registrar en el ensayo",
    "Record prior debt only": "Registrar únicamente deuda anterior",
    "Record production": "Registrar producción",
    "Recorded": "Registrada",
    "Recorded pieces": "Piezas registradas",
    "Recorded sales": "Ventas registradas",
    "Recorded weight": "Peso registrado",
    "Recovered": "Recuperado",
    "Reference": "Referencia",
    "Reference added to the chat draft.": "Referencia añadida al borrador del chat.",
    "Refresh": "Actualizar",
    "Refresh movements.": "Vuelve a consultar los movimientos.",
    "Refresh to check the latest review.": "Actualiza para comprobar la revisión vigente.",
    "Register": "Caja",
    "Register closed": "Caja cerrada",
    "Register for ": "Caja de ",
    "Register location": "Ubicación de caja",
    "Register name": "Nombre de caja",
    "Register open": "Caja abierta",
    "Register transaction": "Movimiento de caja",
    "Register · ": "Caja · ",
    "Registers and team": "Cajas y equipo",
    "Remaining ": "Quedan ",
    "Reminder": "Recordatorio",
    "Remove": "Quitar",
    "Remove access": "Retirar acceso",
    "Remove assignment for ": "Quitar asignación de ",
    "Remove minimum": "Quitar mínimo",
    "Rename group": "Renombrar grupo",
    "Reopen this chat to insert the reference.": "Vuelve a abrir esta conversación para insertar la referencia.",
    "Repeat practice": "Repetir ensayo",
    "Replacement · ": "Sustitución · ",
    "Replacing this photo keeps the previous one on file. Review the line items against the new image before continuing.": "Al reemplazar la foto se conserva la anterior como antecedente. Revisa las partidas con la nueva imagen antes de continuar.",
    "Report": "Informe",
    "Request review": "Pedir revisión",
    "Response language": "Idioma de las respuestas",
    "Responses": "Respuestas",
    "Resulting balance": "Saldo resultante",
    "Resume backups": "Reanudar copias",
    "Resume setup": "Reanudar configuración",
    "Resuming automatically in ": "Continuación automática en ",
    "Retail price per kg": "Precio al público por kg",
    "Retail store": "Tienda",
    "Retain until": "Conservar hasta",
    "Retake photo": "Repetir foto",
    "Retrieve result": "Recuperar resultado",
    "Retry": "Reintentar",
    "Return to setup": "Volver a configuración",
    "Review": "Revisar",
    "Review adjustment": "Revisar ajuste",
    "Review approval": "Revisar autorización",
    "Review archiving without payment": "Revisar archivo sin cobro",
    "Review assignment for ": "Revisar asignación de ",
    "Review before saving": "Revisión antes de guardar",
    "Review cash payment": "Revisar pago en efectivo",
    "Review close": "Revisar cierre",
    "Review count": "Revisar conteo",
    "Review customer": "Revisar cliente",
    "Review decision": "Revisar decisión",
    "Review delivery": "Revisar recepción",
    "Review device link": "Revisar vínculo de dispositivo",
    "Review entry": "Revisar registro",
    "Review exact cash payment": "Revisar efectivo exacto",
    "Review group name": "Revisar nombre del grupo",
    "Review historical practice": "Revisar ensayo histórico",
    "Review link": "Revisar vínculo",
    "Review lot cost": "Revisar costo del lote",
    "Review new cashier": "Revisar alta de cajero",
    "Review new product": "Revisar creación de ficha",
    "Review new record": "Revisar alta",
    "Review new register": "Revisar nueva caja",
    "Review opening": "Revisar apertura",
    "Review order": "Revisar pedido",
    "Review payment": "Revisar pago",
    "Review pending alerts and acknowledge the ones you have read.": "Consulta los avisos pendientes y confirma los que has revisado.",
    "Review preferences": "Revisar preferencias",
    "Review previous catalog": "Revisar catálogo anterior",
    "Review product": "Revisar ficha",
    "Review production": "Revisar producción",
    "Review products and stock": "Revisar productos y saldos",
    "Review proposal · ": "Revisar propuesta · ",
    "Review recipe": "Revisar receta",
    "Review request": "Solicitud de revisión",
    "Review revocation": "Revisar revocación",
    "Review routine": "Revisar rutina",
    "Review rows": "Revisar filas",
    "Review sale": "Revisar venta",
    "Review sale change": "Revisar cambio de venta",
    "Review sale link": "Revisar vínculo de venta",
    "Review scanned draft": "Revisar borrador leído",
    "Review settings": "Revisar configuración",
    "Review source row": "Revisar fila de origen",
    "Review stock": "Revisar existencias",
    "Review the data before continuing.": "Revisa los datos antes de continuar.",
    "Review the list before continuing.": "Revisa la lista antes de continuar.",
    "Review the payment breakdown.": "Revisa el desglose del cobro.",
    "Review these items · ": "Revisa estos artículos · ",
    "Review transaction": "Revisar movimiento",
    "Review verification": "Revisar comprobación",
    "Review your settings": "Revisa tu configuración",
    "Reviewed total": "Total revisado",
    "Revision ": "Revisión ",
    "Revoke access": "Revocar acceso",
    "Room temperature": "Ambiente",
    "Rounding · positive ": "Redondeos · positivos ",
    "Row key": "Clave de la fila",
    "Row notes": "Observaciones de la fila",
    "Rows": "Filas",
    "Sale": "Venta",
    "Sale ": "Venta ",
    "Sale action": "Acción sobre venta",
    "Sale correction": "Corrección de venta",
    "Sale for review": "Venta para revisión",
    "Sale from this shift": "Venta de esta jornada",
    "Sale total": "Total de venta",
    "Sales": "Ventas",
    "Sales and payment totals include entire receipts with a match. Weight and piece totals only include matching lines.": "Las ventas y los medios de pago incluyen los tickets completos que contienen la coincidencia. El peso y las piezas solo suman partidas coincidentes.",
    "Sales and transactions": "Ventas y movimientos",
    "Sales group": "Grupo de venta",
    "Sales history": "Historial de ventas",
    "Sales in period · ": "Ventas del intervalo · ",
    "Sales receipt": "Ticket de venta",
    "Sales units": "Unidades de venta",
    "Sales · ": "Ventas · ",
    "Sample alert": "Ejemplo de aviso",
    "Sample name": "Nombre de prueba",
    "Sample preview. No messages will be sent.": "Vista previa ficticia. No se envían mensajes.",
    "Sample price": "Precio de prueba",
    "Sample transaction": "Ejemplo de mostrador",
    "Sample unit": "Unidad de prueba",
    "Save": "Guardar",
    "Save and finish later": "Guardar y seguir después",
    "Save and open Products": "Guardar y abrir Productos",
    "Save as order": "Guardar como pedido",
    "Save new page": "Guardar nueva página",
    "Save new version": "Guardar nueva versión",
    "Save review": "Guardar revisión",
    "Save to store": "Guardar en el negocio",
    "Saving the count leaves the adjustment pending review.": "Guardar el conteo deja el ajuste pendiente de revisión.",
    "Saving will remove contact details and the reminder and unlink associated sales.": "Al guardar se quitarán el contacto y el recordatorio, y se desvincularán las ventas asociadas.",
    "Scan locally": "Leer localmente",
    "Scanned total": "Total leído",
    "Scanner": "Lector",
    "Schedule the reminder before the record expires.": "El recordatorio debe ocurrir antes de que venza la ficha.",
    "Search in ": "Buscar en ",
    "Search to add": "Buscar para añadir",
    "Second drive": "Segunda unidad",
    "Select": "Selecciona",
    "Select an active product.": "Selecciona un producto activo.",
    "Select text": "Seleccionar texto",
    "Select the business agent": "Selecciona el agente del negocio",
    "Select the chat for this proposal.": "Selecciona la conversación de esta propuesta.",
    "Select the local Commerce agent and reopen My business.": "Selecciona el agente Comercio de esta computadora y vuelve a abrir Mi negocio.",
    "Select the matching item from the list to approve it.": "Elige el artículo correspondiente en la lista para autorizarlo.",
    "Select this only to review a past snapshot. Leave it unchecked to sell from current stock.": "Elige esta opción solo para revisar un corte anterior. Para vender con existencias actuales, déjala sin marcar.",
    "Selection": "Selección",
    "Sell": "Vender",
    "Send to register": "Pasar a caja",
    "Separate stock balances": "Existencias independientes",
    "Service": "Servicio",
    "Set minimums to track replenishment.": "Configura mínimos para vigilar la reposición.",
    "Set up routine": "Configurar rutina",
    "Set up the schedule in More → Pending before enabling alerts.": "Configura la rutina en Más → Pendientes antes de activar los avisos.",
    "Set up your first item": "Prepara tu primer artículo",
    "Settings": "Configuración",
    "Settings changed in another session. Your edits are still here.": "La configuración cambió en otra sesión. Conservamos tu edición.",
    "Setup complete": "Alta completada",
    "Setup revisions": "Revisiones de configuración",
    "Setup · ": "Configuración · ",
    "Shared stock source": "Mismo origen al vender",
    "Shift": "Jornada",
    "Shift closed": "Jornada cerrada",
    "Show": "Mostrar",
    "Show personal alerts": "Mostrar avisos personales",
    "Showing 6 of ": "Mostrando 6 de ",
    "Showing up to 100 records.": "Se muestran hasta 100 fichas.",
    "Shows purchases by weight for this period and cumulative cost recovery. Gross profit requires a reconciled balance and documented additional costs.": "Se muestran las compras por peso del intervalo y su recuperación acumulada. La utilidad bruta requiere saldo conciliado y costos adicionales documentados.",
    "Sign in again.": "Vuelve a identificarte.",
    "Similar invoice found": "Nota similar a otra",
    "Simulate pieces": "Simular piezas",
    "Simulate weight in kg": "Simular kilos",
    "Simulate without saving": "Simular sin guardar",
    "Simulated balance": "Saldo simulado",
    "Simulated sale": "Venta simulada",
    "Simulation · no changes saved": "Simulación · sin cambios guardados",
    "Skip": "Omitir",
    "Skip row": "Omitir fila",
    "Skipped": "Omitido",
    "Some data is missing or incorrectly formatted.": "Faltan datos o el formato es incorrecto.",
    "Source": "Origen",
    "Source list · up to 15 MiB": "Lista de origen · hasta 15 MiB",
    "Source lot": "Lote de origen",
    "Source row": "Fila de origen",
    "Source to track": "Origen a vigilar",
    "Sources": "Orígenes",
    "Space for originals": "Espacio para originales",
    "Spacing": "Espaciado",
    "Spanish": "Español",
    "Species": "Especie",
    "Split or custom payment": "Pago mixto o personalizado",
    "Start view": "Vista inicial",
    "Start your shift": "Abre tu jornada",
    "Status": "Estado",
    "Status without business data": "Estado sin datos del negocio",
    "Step": "Paso",
    "Still to allocate ": "Falta asignar ",
    "Stock and payments are simulated. No sales are saved or inventory changed.": "El saldo y el cobro son simulados. No se guardan ventas ni se modifica el inventario.",
    "Stock count by weight": "Conteo por peso",
    "Stock file": "Archivo de existencias",
    "Stock imported. Review balances and prices before selling.": "Existencias incorporadas. Revisa los saldos y los precios antes de vender.",
    "Stock link": "Vínculo de existencias",
    "Stock movements by source": "Movimientos del origen",
    "Stock policy": "Política de existencias",
    "Stock source": "Origen de existencias",
    "Store the key and receipts on another volume, outside the installation. Keep a secure duplicate off this computer.": "Guarda la clave y los comprobantes en otro volumen, fuera de la instalación. Conserva un duplicado seguro fuera del equipo.",
    "Style": "Estilo",
    "Suggested": "Sugerido",
    "Suggested group": "Grupo sugerido",
    "Suggested restocking": "Reposiciones sugeridas",
    "Suggestions do not add stock.": "Las sugerencias no crean inventario.",
    "Sum of completed lines": "Suma de partidas completas",
    "Supplier": "Proveedor",
    "Supplier balances": "Saldos por proveedor",
    "Supplier invoice number": "Folio del proveedor",
    "Supplier payment": "Abono a proveedor",
    "Support diagnostics": "Diagnóstico para soporte",
    "Sync": "Sincronización",
    "Take payment": "Cobrar",
    "Tasks by product": "Pendientes por producto",
    "Template": "Plantilla",
    "The CSV includes current line items in these results. Store it privately.": "El CSV incluye las partidas vigentes de esta consulta. Conserva el archivo en un lugar privado.",
    "The balance changed. Review the lot.": "Revisa el lote, su saldo cambió.",
    "The balance changed. Select the lot again.": "El saldo cambió. Vuelve a seleccionar el lote.",
    "The chat must belong to the active connection.": "La conversación debe pertenecer a la conexión activa.",
    "The cost changed. Refresh the report.": "El costo cambió. Vuelve a consultar el informe.",
    "The customer authorized storing contact details and linking sales": "El cliente autorizó guardar el contacto y relacionar sus ventas",
    "The data changed. Check the quantities and review again.": "Los datos cambiaron. Comprueba las cantidades y vuelve a revisar.",
    "The group changed. Select it again.": "El grupo cambió. Vuelve a seleccionarlo.",
    "The local scanner could not read this document. Enter the data manually.": "El lector local no pudo leer el documento. Introduce los datos a mano.",
    "The lot changed. Count it again.": "El lote cambió. Haz un conteo nuevo.",
    "The product changed since this proposal was prepared. Check the product again.": "La ficha cambió desde que se preparó esta propuesta. Vuelve a consultar el producto.",
    "The product will use the new source name.": "La ficha llevará el nombre del origen nuevo.",
    "The profile changed on another device.": "El perfil cambió en otro dispositivo.",
    "The proposal expired. Review it again.": "La propuesta venció. Vuelve a revisarla.",
    "The proposal expired. Review the record again.": "La propuesta venció. Vuelve a revisar el registro.",
    "The receipt changed. Check the cash received.": "Cambió el ticket. Revisa el efectivo recibido.",
    "The receipt changed. Review it again before taking payment.": "El ticket cambió. Vuelve a revisar antes de cobrar.",
    "The record changed. Reopen it to edit the latest version.": "La ficha cambió. Vuelve a abrirla para editar la última versión.",
    "The result could not be confirmed. Check the status before trying again.": "No se pudo confirmar el resultado. Consulta el estado antes de repetir la operación.",
    "The review changed. Your edits have been kept but not applied.": "La revisión cambió. Conservamos tu edición sin aplicar.",
    "The service will check for pending tasks every 15 minutes, even with this panel closed. Alerts stay on this computer.": "El servicio consultará tus pendientes cada quince minutos, incluso con el panel cerrado. Los avisos se quedan en esta computadora.",
    "The service will reuse your backup drive and key folder. Make sure both are available.": "Se volverá a usar el disco y la carpeta de claves que configuraste. Comprueba que estén disponibles.",
    "The shift changed. Select the record again.": "La jornada cambió. Vuelve a seleccionar el registro.",
    "The shift has closed. The adjustment will be recorded separately.": "La jornada ya cerró. El ajuste quedará registrado por separado.",
    "The sum differs from the original.": "La suma no coincide con el original.",
    "The sum must match the invoice total.": "La suma debe coincidir con el total de la nota.",
    "The summary will appear at the scheduled time.": "El resumen aparecerá a la hora programada.",
    "These controls work privately without sending information to the chat.": "Estos controles son privados y funcionan sin enviar información al chat.",
    "These figures come from the imported snapshot. Sales and register transactions are disabled.": "Estos datos pertenecen al corte importado. Las ventas y los movimientos de caja están desactivados.",
    "This access code is already linked.": "Este código de acceso ya está vinculado.",
    "This action sends no messages.": "Esta acción no envía mensajes.",
    "This changes only your preferences for this business. Language and voice guide the assistant.": "Solo cambia tus preferencias en este negocio. El idioma y la voz son indicaciones para el asistente.",
    "This computer will store a copy. Back up to an external drive as well in case you lose this device.": "Se guardará una copia en esta computadora. Para protegerte ante la pérdida del equipo necesitas también un disco externo.",
    "This device uses the list to identify the source. The file stays local. Only its checksum and the data in the row you review are saved.": "La lista se usa en este equipo para identificar su procedencia. El archivo permanece local. Solo se guardan la huella y los datos de la fila que revises.",
    "This document requires different handling. Check whether it is a payment receipt and correct the type before recording it.": "Este documento requiere otro tratamiento. Verifica si es un comprobante y corrige el tipo antes de registrarlo.",
    "This increases the amount owed without changing stock.": "Aumentará el saldo por pagar sin modificar las existencias.",
    "This item was inactive in the previous list.": "Este artículo estaba inactivo en la lista anterior.",
    "This moves the entire payment. Methods with proof or verification are locked.": "Se mueve la partida completa. Los medios con comprobante o verificación quedan bloqueados.",
    "This name already exists in the catalog. Review the existing item.": "El nombre ya existe en el catálogo. Revisa la ficha anterior.",
    "This only creates the item. Enter the stock source and opening balance before selling.": "Solo se crea el artículo. Registra el origen y el saldo inicial antes de vender.",
    "This panel requires version ": "Este panel necesita la versión ",
    "This product already exists. Consider linking it.": "Ya existe esa ficha. Revisa la opción de vincular.",
    "This proposal cannot be edited. Use the controls to create another.": "Esta propuesta no permite edición. Prepara otra desde los controles.",
    "This proposal is no longer available. Refresh your inbox.": "La propuesta ya no está disponible. Actualiza la bandeja.",
    "This proposal is no longer valid. Review the data again.": "La propuesta ya no es válida. Vuelve a revisar los datos.",
    "This receipt is no longer pending. Check the history before continuing.": "El ticket dejó de estar pendiente. Comprueba el historial antes de continuar.",
    "This record changed. Reopen it before saving.": "La ficha cambió. Vuelve a abrirla antes de guardar.",
    "This row is already recorded. Look up its key in the previous catalog.": "Ya se registró esta fila de la lista. Busca su clave en el catálogo anterior.",
    "This search is separate from sales. It covers the 100 most recent documents across all dates.": "Consulta independiente de las ventas. Busca entre los últimos 100 documentos de todas las fechas.",
    "This session cannot run this query.": "Consulta no disponible para esta sesión.",
    "This simulation leaves stock unchanged.": "Esta simulación no cambia las existencias.",
    "This source needs a documented opening balance.": "Falta documentar el saldo inicial de este origen.",
    "This starts a full backup now and every ten minutes while the service is running. Monitor free disk space.": "Autorizas la primera copia y una copia completa cada diez minutos mientras el servicio esté activo. Vigila el espacio libre.",
    "This store is reserved for historical practice. Use a different store for live operations.": "Esta tienda está reservada para el ensayo histórico. Para operar necesitas otra tienda.",
    "This will remove the receipt from pending sales. Its image will be kept for reference without affecting the register or inventory.": "El ticket se retirará de las ventas pendientes. Su imagen quedará como antecedente sin modificar caja ni inventario.",
    "Times use Central Mexico time. Each closing retains the figures verified at the time.": "Horarios del centro de México. Cada cierre conserva las cifras que se comprobaron en ese momento.",
    "To": "Hasta",
    "To finish practice setup, import historical stock for at least one source or one product sold by the piece.": "Para finalizar el ensayo, importa al menos un origen o una ficha por piezas con su inventario histórico.",
    "To finish setup, enter at least one item with a price, stock source and verified balance.": "Para finalizar, registra al menos un artículo con precio, origen y saldo comprobado.",
    "To import": "Por incorporar",
    "To practice with a past snapshot, start a new store with no stock or transactions.": "Para ensayar con un corte anterior usa una tienda nueva, sin inventario ni movimientos.",
    "To protect your information, this panel only opens with the local Commerce agent.": "Para proteger tu información, el panel solo se abre con el agente Comercio de esta computadora.",
    "To split the payment, divide the total among the methods.": "Para pago mixto, reparte el total entre los medios.",
    "Today's closings · ": "Cierres de hoy · ",
    "Today's register": "Caja de hoy",
    "Total additional cost": "Costo adicional total",
    "Total weight": "Peso total",
    "Tracking unit": "Unidad de control",
    "Transaction": "Movimiento",
    "Transaction amount": "Importe del movimiento",
    "Transaction details": "Detalle de la operación",
    "Transfer": "Traslado",
    "Transfer destination": "Destino del traslado",
    "Try a product": "Probar un producto",
    "Try a sale without saving": "Probar venta sin guardar",
    "Try another name or group.": "Prueba otro nombre o grupo.",
    "Unassigned": "Sin asignar",
    "Unavailable": "No disponible",
    "Unchecked": "Sin comprobar",
    "Unconfirmed scan": "Lectura sin confirmar",
    "Under review": "En revisión",
    "Unidentified": "Sin identificar",
    "Unit": "Unidad",
    "Unit of sale": "Unidad de la ficha",
    "Unit price": "Precio unitario",
    "Unit price MXN": "Precio unitario MXN",
    "Units": "Unidades",
    "Unlink": "Desvincular",
    "Unpin": "Soltar",
    "Unverified": "Por comprobar",
    "Up to date": "Al día",
    "Update proposal": "Actualizar propuesta",
    "Update the service to set up this business.": "Actualiza el servicio para configurar este negocio.",
    "Updating invalidates the previous link. The transaction will still need confirmation.": "Al actualizar se invalida el enlace anterior. La operación seguirá pendiente de confirmación.",
    "Upload unconfirmed. Retry with the same file or look up the saved document.": "No se confirmó la carga. Reintenta con el mismo archivo o busca el documento guardado.",
    "Use YYYY-MM-DD for the date. Include condition (ambient, fresh, chilled or frozen), location and reference. Keep one reference per product sold by the piece and a separate one per bulk lot.": "Fecha AAAA-MM-DD, condición (ambiente, fresco, refrigerado o congelado), ubicación y referencia. Conserva la referencia por producto en piezas y usa una distinta para cada lote a granel.",
    "Use an empty private folder on a different drive from the store. In Finder, select the folder and press ⌥⌘C to copy its path.": "Usa una carpeta privada vacía en un disco distinto al de la tienda. En Finder, selecciona la carpeta y pulsa ⌥⌘C para copiar su ruta.",
    "Use kg or piece for the unit, prices in pesos and yes or no for active status. Separate aliases with |. Use the same source for products sold by weight that share stock. Leave unknown prices blank.": "Indica kg o pieza, precio en pesos, activo sí o no y otros nombres separados con |. Usa el mismo origen si varios productos por kilo comparten saldo. Deja vacío un precio desconocido.",
    "Use only verified current stock. For an older snapshot, enable historical practice in settings before uploading.": "Solo inventario actual comprobado. Si tienes un corte antiguo, activa el ensayo histórico en la configuración antes de cargarlo.",
    "Use suggestions": "Usar sugerencias",
    "Use suggestions for this business type": "Usar sugerencias del giro",
    "Use the first Excel sheet or a CSV up to 2 MB and 2,000 rows. Use one row per lot and one opening date per source.": "Primera hoja de Excel o CSV de hasta 2 MB y 2,000 filas. Usa una fila por lote y una sola fecha de apertura por origen.",
    "Use the first sheet, up to 2 MB and 2,000 rows. Use one row per product and these headers in the first row.": "Primera hoja, hasta 2 MB y 2,000 filas. Usa una fila por producto. En la primera fila escribe estos encabezados.",
    "Use the public code from the cashier's separate profile. Never share credentials.": "Usa el código público del perfil independiente del cajero. Nunca compartas credenciales.",
    "Use up to two decimal places.": "Usa cantidades con hasta dos decimales.",
    "Use voice when available": "Prefiero usar voz cuando esté disponible",
    "Usual payment methods": "Medios habituales",
    "Valid until ": "Vigente hasta ",
    "Verified": "Verificado",
    "Verified amount": "Importe verificado",
    "Verified reference": "Referencia comprobada",
    "Verified · ": "Verificado · ",
    "Verify digital payments before marking them as confirmed.": "Verifica los abonos digitales antes de darlos por comprobados.",
    "Verify that this is another valid sale from the same shift.": "Revisa que sea otra venta válida de la misma jornada.",
    "Verify the amounts and complete each item.": "Coteja los importes y completa la entrada por cada artículo.",
    "Verify the backup before going live.": "Falta verificar el respaldo para una operación real.",
    "Verify the restore before resuming the shift.": "Comprueba la restauración antes de reanudar la jornada.",
    "Version": "Versión",
    "Version ": "Versión ",
    "View alerts here. No external messages or purchases will be made.": "El aviso se consulta aquí. No se envían mensajes externos ni se realizan compras.",
    "View closings": "Consultar cierres",
    "View customers": "Ver clientes",
    "View full size": "Ver tamaño original",
    "View more movements": "Ver más movimientos",
    "View more revisions": "Ver más revisiones",
    "View movements": "Consultar movimientos",
    "View original": "Ver original",
    "View previous changes": "Consultar cambios anteriores",
    "View register": "Ver caja",
    "View sale": "Ver venta",
    "View support summary": "Ver texto para soporte",
    "Void incorrect sale": "Anular registro erróneo",
    "Void sale": "Anular venta",
    "Voided": "Anulada",
    "Voided · ": "Anulada · ",
    "Voiding returns stock to its original lots and deducts revenue.": "Anular restituye las existencias a sus lotes originales y descuenta el ingreso.",
    "Waiting for an administrator": "En espera de administración",
    "Waiting for an administrator.": "En espera de administración.",
    "Waste": "Merma",
    "Weight": "Peso",
    "Weight and pieces": "Peso y piezas",
    "Weight example · Grains,,12.350,,2026-04-15,ambient,Warehouse,A-01": "Ejemplo por peso · Granos,,12.350,,2026-04-15,ambiente,Bodega,A-01",
    "Weight in kg": "Cantidad en kg",
    "Weight only": "Solo peso",
    "What do you sell each day?": "¿Qué vendes cada día?",
    "What makes this one different": "Por qué es distinta",
    "What to check": "Qué revisar",
    "What you sell, how much and how customers pay": "Qué vendes, cuánto y cómo te pagan",
    "Whole carcass": "Canal entera",
    "With price and stock": "Con precio y saldo",
    "Yes": "Sí",
    "Yield": "Rendimiento",
    "Yield in kg": "Rendimiento en kilos",
    "You": "Tú",
    "You can set up recipes and alerts later. Saving settings leaves the register closed and excludes practice balances.": "Puedes completar recetas y avisos después. Guardar la configuración no abre caja ni importa saldos de práctica.",
    "You do not have permission for this action.": "Tu acceso no permite esta acción.",
    "Your business": "Tu negocio",
    "Your manual entries are still here. Remove them first to start from the scan.": "Conservamos tus partidas manuales. Para comenzar desde la lectura, quita primero esas partidas.",
    "Zero prior balance": "Saldo previo cero",
    "business setup": "configuración del comercio",
    "catalog.csv": "catalogo.csv",
    "closing": "cierre",
    "customer-": "cliente-",
    "date": "fecha",
    "from": "desde",
    "invoice": "nota",
    "line item ": "partida ",
    "line-items-": "partidas-",
    "method": "medio",
    "name,group,unit,price,active,alias,source": "nombre,grupo,unidad,precio,activo,alias,origen",
    "pc": "pza",
    "piece": "pieza",
    "product": "producto",
    "product ": "producto ",
    "register": "caja",
    "sale": "venta",
    "sale ": "venta ",
    "sell": "vender",
    "setup · revision ": "alta · revisión ",
    "shift": "jornada",
    "source,group,kilograms,pieces,date,condition,location,reference": "origen,grupo,kilos,piezas,fecha,condición,ubicación,referencia",
    "stock.csv": "existencias.csv",
    "store": "tienda",
    "to": "hasta",
    "update ": "actualización ",
    "view ": "vista ",
    "‹ All": "‹ Todos",
    "‹ Customers": "‹ Clientes",
    "‹ Edit receipt": "‹ Editar ticket"
  }
}
