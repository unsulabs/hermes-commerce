// Laboratory renderer for commerce.private.v1. A trusted host owns RPC, identity,
// camera access and revocation. This module has no transport and opens no window.
const active = new WeakMap()
const kinds = new Set(['select','catalog','quantity','decision','camera'])
const defined = value => typeof value==='string' && value.trim().length>0
const uuid = value => typeof value==='string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value)
const limits = {kg:3,MXN:2,piezas:0,folio:0}
const styles = `
.hcv{--ink:#1a362f;--soft:#52675f;--line:#d6e1d8;--card:#fff;--wash:#f2f6ee;--accent:#106049;--focus:#944916;--error:#96361f;
  color:var(--ink);background:var(--card);font:16px/1.45 system-ui,sans-serif;font-variant-numeric:tabular-nums;
  inline-size:100%;max-inline-size:34rem;max-block-size:100%;margin-inline:auto;overflow:auto;overscroll-behavior:contain;
  padding:clamp(14px,4vw,24px);padding-bottom:max(22px,env(safe-area-inset-bottom));border-radius:20px;
  border:1px solid var(--line);box-sizing:border-box;overflow-wrap:anywhere;container:private-ticket/inline-size}
.hcv *{box-sizing:border-box;min-inline-size:0}
.hcv :is(p,h2,figure){margin:0}
.hcv h2{font-size:1.36em;letter-spacing:-.027em;line-height:1.25;color:inherit}
.hcv .strip,.hcv .entry{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.hcv .strip{padding-bottom:12px;border-bottom:1px solid var(--line);font-weight:650}
.hcv .tag{font-size:.77em;font-weight:650;padding:5px 10px;letter-spacing:.015em;color:var(--accent);background:var(--wash);border-radius:30px}
.hcv .main,.hcv .rows,.hcv form{display:grid;gap:14px}
.hcv .rows{gap:9px}
.hcv .muted,.hcv .problem{color:var(--soft);font-size:.9em}
.hcv .problem:not(:empty){color:var(--error);font-weight:600}
.hcv .problem:empty,.hcv [hidden]{display:none}
.hcv .line{padding-block:10px;border-bottom:1px dashed var(--line);white-space:pre-wrap;unicode-bidi:plaintext}
.hcv .key{font-weight:700;background:var(--wash);padding:14px;border-radius:12px;font-size:1.08em}
.hcv :is(input,button){font:inherit;min-block-size:50px;inline-size:100%;border-radius:13px;
  background:var(--card);color:var(--ink);border:1px solid var(--line);padding:12px 14px;touch-action:manipulation}
.hcv input{font-size:max(16px,1em)}
.hcv label{font-size:.91em;color:var(--soft);font-weight:600}
.hcv button{cursor:pointer;font-weight:610;white-space:normal;text-align:start;overflow-wrap:anywhere}
.hcv .action{display:flex;align-items:center;justify-content:space-between;gap:10px}
.hcv .amount{font-weight:550;color:var(--accent);font-size:.93em}
.hcv .main-button{background:var(--accent);color:white;border-color:transparent;text-align:center}
.hcv .plain{text-align:center}
.hcv button:active:not(:disabled){box-shadow:inset 0 0 0 3px currentColor}
.hcv button:disabled{opacity:.55;cursor:default}
.hcv :focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.hcv .entry>input{flex:1 1 9rem}
.hcv .entry>button{flex:1 0 6rem;inline-size:auto}
.hcv .quantity{font-size:1.65em;padding:16px;background:var(--wash);font-weight:650}
.hcv img{display:block;inline-size:100%;max-block-size:50vh;object-fit:contain;background:var(--wash);border-radius:12px}
@container private-ticket (max-width:18rem){.hcv .action{display:grid;gap:4px}}
@media(prefers-color-scheme:dark){.hcv{--card:#142721;--ink:#f0f7f0;--soft:#bbcbc1;--line:#435e54;--wash:#213e34;--accent:#8ae2be;--focus:#ffd298;--error:#ffb59f}.hcv .main-button{color:#10251d}}
@media(forced-colors:active){.hcv .main-button{border-color:ButtonText}}
`

function check(event,p){
  if(!kinds.has(event)||p?.version!==1||!uuid(p.nonce))throw new TypeError('Unsupported private request.')
  if(event==='camera'){
    if(p.purpose!=='sale'||!Number.isInteger(p.maxBytes)||p.maxBytes<1||p.maxBytes>15728640)
      throw new TypeError('Unsupported image source.')
    return
  }
  if(!defined(p.title)||p.title.length>65536)throw new TypeError('Missing title.')
  if(event==='quantity'){
    if(!Object.hasOwn(limits,p.unit)||limits[p.unit]!==p.decimals)throw new TypeError('Unsupported unit.')
    return
  }
  if(!Array.isArray(p.actions)||p.actions.length>(event==='catalog'?80:120)||
    p.actions.some(a=>!uuid(a?.id)||!defined(a.label)||a.label.length>1024)||
    new Set(p.actions.map(a=>a.id)).size!==p.actions.length)throw new TypeError('Invalid actions.')
  if(event==='catalog'){
    if(typeof p.filter!=='string'||p.filter.length>160||!Number.isSafeInteger(p.offset)||!Number.isSafeInteger(p.count)||
      p.offset<0||p.offset%80!==0||p.count<0||p.offset>p.count||p.actions.length!==Math.min(80,p.count-p.offset))
      throw new TypeError('Invalid page.')
  }else if(!p.actions.length||event==='decision'&&(!uuid(p.revision)||p.actions.length!==2)){
    throw new TypeError('Incomplete decision.')
  }
}

function validQuantity(value,decimals){
  if(!/^\d{1,10}([.,]\d{1,3})?$/.test(value))return false
  const [whole,part='']=value.split(/[.,]/)
  return part.length<=decimals && Number(whole+part.padEnd(decimals,'0'))<=1_000_000_000
}

function photoData(photo,limit){
  if(!photo||!['image/png','image/jpeg'].includes(photo.mime)||'path' in photo||
    !defined(photo.data)||photo.data.length>4*Math.ceil(limit/3)||photo.data.length%4||
    !/^[a-zA-Z\d+/]+={0,2}$/.test(photo.data)||atob(photo.data).length>limit)throw Error()
  return {mime:photo.mime,data:photo.data}
}

// Content is inserted as text only. A host replacement invalidates every previous
// listener and outstanding camera result, even if it reuses the same root element.
export async function present(root,method,params,{camera,signal}={}){
  const event=typeof method==='string'?method.replace(/^commerce\./,''):''
  const p=structuredClone(params)
  active.get(root)?.()
  check(event,p)
  const document=root.ownerDocument
  function tag(name,text,style){
    const node=document.createElement(name)
    if(style)node.className=style
    if(text!=null)node.textContent=text
    return node
  }
  const card=tag('section',null,'hcv')
  card.lang='en'
  card.setAttribute('aria-label','Private practice register')
  card.dataset.testid='commerce-view'
  card.dataset.event=event
  const controller=new AbortController()
  const body=tag('div',null,'main')
  const header=tag('header',null,'strip')
  header.append(tag('span','Private register'),tag('span','Test mode','tag'))
  body.append(header)
  card.append(tag('style',styles),body)
  const issue=tag('p','','problem')
  issue.setAttribute('role','alert')
  const problem=message=>{issue.textContent=message}
  const heading=tag('h2')
  heading.tabIndex=-1
  body.append(heading)
  const rows=tag('div',null,'rows')
  return new Promise((resolve,reject)=>{
    let timer
    const isLive=()=>!controller.signal.aborted&&active.get(root)===abort&&card.parentNode===root
    function cleanup(){
      clearTimeout(timer)
      signal?.removeEventListener('abort',abort)
      if(active.get(root)===abort)active.delete(root)
      card.remove()
      card.replaceChildren()
      controller.abort()
    }
    function abort(){
      cleanup()
      reject(new DOMException('Private view closed.','AbortError'))
    }
    function send(value){
      if(!isLive())return
      cleanup()
      resolve({event,nonce:p.nonce,...value})
    }
    function button(label,click,style='plain',id){
      const b=tag('button',label,style)
      b.type='button'
      if(id)b.dataset.testid=id
      b.addEventListener('click',e=>{if(isLive())click(e)},{signal:controller.signal})
      return b
    }
    function submit(label,id){
      const b=tag('button',label,'main-button')
      b.type='submit'
      b.dataset.testid=id
      return b
    }
    function renderChoices(){
      const text=p.title.split('\n')
      heading.textContent=text.shift()
      if(text.length){
        const details=tag('div')
        for(const line of text)details.append(tag('p',line,/^(Total |Sale |Record this)/.test(line)?'line key':'line'))
        body.append(details)
      }
      if(event==='catalog'){
        const form=tag('form')
        const entry=tag('div',null,'entry')
        const search=tag('input')
        search.setAttribute('aria-label','Search products')
        search.placeholder='Product name'
        search.type='search'
        search.enterKeyHint='search'
        search.autocomplete='off'
        search.dataset.testid='filter'
        search.value=p.filter
        entry.append(search,submit('Search','submit-filter'))
        form.append(entry)
        form.addEventListener('submit',e=>{
          e.preventDefault()
          const value=search.value.trim()
          if([...value].length>80||/[\p{Cc}\p{Cf}]/u.test(value)){
            problem('Enter up to 80 visible characters.')
            search.focus()
            return
          }
          send({input:'filter',value})
        },{signal:controller.signal})
        body.append(form)
        const end=p.offset+p.actions.length
        body.append(tag('p',p.count?('Products '+(p.offset+1)+'–'+end+' of '+p.count):'No matches. Try another name.','muted'))
        const pager=tag('div',null,'entry')
        if(p.offset)pager.append(button('Previous',()=>send({input:'button',action:'back'})))
        if(end<p.count)pager.append(button('Next',()=>send({input:'button',action:'next'})))
        if(pager.childElementCount)body.append(pager)
      }
      for(const a of p.actions){
        const confirm=event==='decision'&&a.label==='Confirm transaction'
        const option=button(a.label,e=>{
          if(event==='decision'&&!e.isTrusted)return
          send({input:'button',action:a.id,...(event==='catalog'?{}:{revision:p.revision??null})})
        },confirm?'main-button':event==='decision'?'plain':'action')
        option.dataset.action=a.id
        if(event==='catalog'&&a.label.includes(' · $')){
          const split=a.label.lastIndexOf(' · $')
          option.setAttribute('aria-label',a.label)
          option.replaceChildren(tag('span',a.label.slice(0,split)),tag('span',a.label.slice(split+3),'amount'))
        }
        rows.append(option)
      }
    }
    function renderQuantity(){
      heading.textContent=p.title
      const unit=({piezas:'pieces',folio:'reference'})[p.unit]??p.unit
      const form=tag('form')
      const field=tag('input')
      field.type='text'
      field.inputMode=p.decimals?'decimal':'numeric'
      field.enterKeyHint='done'
      field.autocomplete='off'
      field.setAttribute('aria-label',p.title)
      field.dataset.testid='quantity'
      field.className='quantity'
      field.placeholder=p.decimals?'0.'+'0'.repeat(p.decimals):'0'
      const hint=p.decimals?'Up to '+p.decimals+' decimal places. Use a period or a comma.':'Enter a whole number.'
      field.setAttribute('aria-description',unit+'. '+hint)
      const label=tag('label','Quantity · '+unit)
      label.append(field)
      form.append(label,tag('p',hint,'muted'),submit('Continue','submit-quantity'))
      form.addEventListener('submit',e=>{
        e.preventDefault()
        const value=field.value.trim()
        if(!validQuantity(value,p.decimals)){
          field.setAttribute('aria-invalid','true')
          problem('Check the amount in '+unit+'. '+hint)
          field.focus()
          return
        }
        send({value})
      },{signal:controller.signal})
      form.addEventListener('input',()=>{problem('');field.removeAttribute('aria-invalid')},{signal:controller.signal})
      rows.append(form)
    }
    function renderCamera(){
      heading.textContent='Ticket photo'
      body.append(tag('p','Use a sample sales ticket only. Avoid personal data and bank receipts.','muted'))
      if(typeof camera!=='function'){problem('Private camera unavailable. Enter the ticket manually.');return}
      let busy=false
      const status=tag('p',null,'muted')
      status.setAttribute('role','status')
      body.append(status)
      const controls=tag('div',null,'rows')
      async function take(){
        if(!isLive()||busy)return
        busy=true
        controls.replaceChildren()
        problem('')
        status.textContent='Preparing image…'
        try{
          const input=await camera({purpose:p.purpose,maxBytes:p.maxBytes,signal:controller.signal})
          if(!isLive())return
          const photo=photoData(input,p.maxBytes)
          const img=tag('img')
          img.alt='Sample ticket preview'
          img.src='data:'+photo.mime+';base64,'+photo.data
          await img.decode()
          if(!isLive())return
          if(img.naturalWidth*img.naturalHeight>40_000_000)throw Error()
          status.textContent='Make sure every line is visible.'
          controls.append(img,button('Use photo',()=>send(photo),'main-button','use-photo'),
            button('Retake photo',take,'plain','camera'))
        }catch{
          if(!isLive())return
          status.textContent=''
          problem('Invalid JPEG or PNG. Try again.')
          controls.append(button('Try again',take,'main-button','camera'))
        }finally{busy=false}
      }
      controls.append(button('Take photo',take,'main-button','camera'))
      rows.append(controls)
    }
    active.set(root,abort)
    if(signal?.aborted){abort();return}
    signal?.addEventListener('abort',abort,{once:true})
    timer=setTimeout(abort,88_000)
    try{
      if(event==='quantity')renderQuantity()
      else if(event==='camera')renderCamera()
      else renderChoices()
      body.append(issue,rows)
      if(!['select','decision'].includes(event))body.append(button('Cancel',abort,'plain','cancel'))
      root.replaceChildren(card)
      heading.focus({preventScroll:true})
    }catch(error){cleanup();reject(error)}
  })
}
