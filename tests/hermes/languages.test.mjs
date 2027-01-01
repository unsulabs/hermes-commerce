import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

// Load the actual single-file contribution with just the host boundary stubbed.
const source = await readFile(new URL('../../plugins/hermes-comercio/desktop/plugin.js',import.meta.url),'utf8')
const moduleText = source.replace(/import \{createElement[\s\S]*?from '@hermes\/plugin-sdk'/, `
  const atom=value=>({get:()=>value,set:next=>{value=next}})
  const useValue=state=>state?.get(), useGatewayActivationEpoch=()=>1
  const useState=initial=>[initial,()=>{}]
  const h=(type,props,...children)=>({type,props,children})
  const host={state:{}}, COMPOSER_AREAS={}, PALETTE_AREA={}, SIDEBAR_NAV_AREA={},
    ROUTES_AREA={}, TRANSCRIPT_DIRECTIVE_AREA={}
`) + '\nexport {setupLabels,methods,tr,items,importNotice,spanishMessages}'
const panel = await import('data:text/javascript;base64,'+Buffer.from(moduleText).toString('base64'))

function mount(storage) {
  let page
  panel.default.register({storage,onDispose(){},registerMany(entries){
    page=entries.find(entry=>entry.id==='page')
  }})
  return ()=>{
    const workspace=page.render()
    const section=workspace.type(workspace.props)
    const select=section.children[1].children[0].children[1]
    return {lang:section.props.lang,selected:select.props.value,
      choose:value=>select.props.onChange({target:{value}})}
  }
}

test('the opening panel switches and remembers language without touching business data',()=>{
  const storage=new Map()
  const render=mount(storage)
  assert.equal(render().lang,'en-US')
  const state={products:[{active:true,id:'a',name:'Cash',saleUnit:'kg',sources:['s'],price:4000}],
    stock:[{source:'s',grams:3000,condition:'ambient'}]}
  const quote=()=>panel.quotation([{id:'a',count:'0.5'}],state)
  const pay=()=>panel.payment({cash:'20',received:'50'},2000)
  const before=[quote(),pay()]
  assert.equal(before[0].total,2000)
  assert.equal(before[1].change,3000)
  render().choose('es')
  assert.equal(render().lang,'es-MX')
  assert.equal(panel.setupLabels[0],'Negocio')
  assert.equal(panel.methods.cash,'Efectivo')
  assert.equal(panel.items(state.products).a,'Cash')
  assert.deepEqual([quote(),pay()],before)
  assert.equal(panel.quotation([{id:'a',count:'4'}],state).lines[0].error,'Existencia insuficiente.')
  assert.equal(panel.importNotice('Missing product name.'),'Falta el nombre del producto.')
  assert.equal(panel.importNotice('Enter a valid name of up to 60 characters.'),'Escribe un nombre válido de hasta 60 caracteres.')
  assert.equal(panel.tr('Untranslated fallback'),'Untranslated fallback')
  assert.deepEqual([...storage],[['panel-language','es']])
  const reopen=mount(storage)
  assert.equal(reopen().selected,'es')
  reopen().choose('en')
  assert.equal(panel.methods.cash,'Cash')
  assert.equal(panel.setupLabels[0],'Business')
})

test('unknown languages fall back to English and blocked storage still allows switching',()=>{
  assert.equal(mount(new Map([['panel-language','constructor']]))().selected,'en')
  const render=mount({get(){throw Error()},set(){throw Error()}})
  render().choose('es')
  assert.equal(render().selected,'es')
  for(const [key,value] of Object.entries(panel.spanishMessages())){
    assert.ok(value.trim(),key)
    assert.equal(panel.tr(key),value)
  }
})
