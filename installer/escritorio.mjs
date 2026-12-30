// Only invoked by lab.sh inside the loopback-only macOS test sandbox.
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {mkdir, readFile} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import {setTimeout as pause} from 'node:timers/promises'
import {once} from 'node:events'

const {HOME:home,HERMES_HOME:root,HC_HERMES_SRC:src,HC_HERMES_PY:python}=process.env
if(process.platform!=='darwin'||process.env.HC_LOOPBACK_GUARD!=='1'||process.env.HC_E2E_CONSENT!=='TRIAL'||
   !/^\/tmp\/hc-desktop-[\w-]+\/home$/.test(home)||root!==join(home,'.hermes')||
   !['1','2','3'].includes(process.argv[2])) throw Error('Use the lab setup assistant.')
const desktop=join(src,'apps/desktop')
const {_electron}=await import(join(desktop,'node_modules/@playwright/test/index.mjs'))
const {seedUiPreferences,DISCOVERY_SPLASHES_SEEN}=await import(join(desktop,'e2e/ui-preferences-seed.ts'))
const executablePath=join(desktop,'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
const userData=join(home,'desktop-test')
await mkdir(userData)
seedUiPreferences(root,DISCOVERY_SPLASHES_SEEN)
const env={PATH:process.env.PATH,HOME:home,HERMES_HOME:root,CFFIXED_USER_HOME:home,USER:'hc_lab',
  HERMES_RUNTIME_DIR:join(home,'runtime'),HERMES_INSTALL_STATE_DIR:join(home,'state'),HERMES_DESKTOP_USER_DATA_DIR:userData,
  HERMES_DESKTOP_IGNORE_EXISTING:'1',HERMES_DESKTOP_ISOLATED_BACKEND:'1',HERMES_DESKTOP_APP_NAME:'CommerceLab-'+randomUUID(),
  HERMES_DESKTOP_HERMES_ROOT:src,HERMES_DESKTOP_PYTHON:python,HERMES_DESKTOP_SKIP_QUIT_CONFIRM:'1',
  HERMES_DESKTOP_SKIP_PROTOCOL_REGISTRATION:'1',HERMES_DISABLE_LAZY_INSTALLS:'1',UV_OFFLINE:'1',PIP_NO_INDEX:'1',
  PYTHONDONTWRITEBYTECODE:'1',GIT_ALLOW_PROTOCOL:'file',GIT_TERMINAL_PROMPT:'0',XDG_CONFIG_HOME:join(home,'config'),
  XDG_DATA_HOME:join(home,'data'),XDG_CACHE_HOME:join(home,'cache')}

async function closeGateway(){
  const {pid}=JSON.parse(await readFile(join(root,'gateway.lock'),'utf8').catch(()=>'{}'))
  if(!Number.isSafeInteger(pid)||pid<2)return
  let cmd
  try{cmd=execFileSync('/bin/ps',['eww','-p',String(pid),'-o','command='],{encoding:'utf8'})}catch{return}
  if(!cmd.includes('HERMES_HOME='+root+' ')||!cmd.includes('hermes'))return
  process.kill(pid,'SIGTERM')
  for(let i=0;i<60;i++){
    await pause(200)
    try{process.kill(pid,0)}catch{return}
  }
  throw Error('Could not stop the temporary Hermes session.')
}

let app
let interrupted=false
let stage='open the window'
function interrupt(){
  interrupted=true
  app?.close().catch(()=>{})
}
process.once('SIGINT',interrupt)
process.once('SIGTERM',interrupt)
try{
  // Chromium cannot nest its macOS sandbox inside the mandatory network-restricted
  // sandbox-exec supplied by lab.sh. Use only the isolated upstream E2E build.
  app=await _electron.launch({executablePath,cwd:desktop,args:[desktop,'--disable-gpu','--no-sandbox','--disable-background-networking'],env,timeout:45000})
  const page=await app.firstWindow({timeout:30000})
  stage='find chat'
  const composer=page.locator('[data-slot="composer-root"] [contenteditable="true"]:visible, [data-slot="composer-root"] textarea:visible').first()
  await composer.waitFor({timeout:80000})
  stage='enable My business'
  // The owner explicitly chose this one signed plugin in the assistant.
  await page.evaluate(()=>localStorage.setItem('hermes.desktop.pluginDecisions.v2',JSON.stringify({'hermes-comercio':true})))
  await page.reload()
  stage='restore chat after enabling the plugin'
  await composer.waitFor({timeout:45000})
  stage='find the My business button'
  await page.locator('[data-slot="composer-leading-actions"] button[title="My business"]:visible').first().click({timeout:30000})
  stage='show the Commerce dashboard'
  await page.locator('.hc-market').first().waitFor({timeout:45000})
  stage='get the test response'
  console.log('My business is open. Chat history will be discarded when you close it.')
  if(process.argv[2]==='3'){
    stage='verify controls without chat'
    await page.locator('.hc-market button:visible').first().waitFor({timeout:30000})
    console.log('Controls available without a chat provider.')
  }else if(process.argv[2]==='2'){
    await composer.click()
    await page.keyboard.insertText('Reply with just these two words Commerce ready')
    await page.keyboard.press('Enter')
    await page.getByText(/^Commerce ready[.!]?$/i).first().waitFor({timeout:90000})
    console.log(process.env.HC_PROVIDER==='go'?'OpenCode Go replied in Hermes Desktop chat.':'Local model replied in Hermes Desktop chat.')
  }else{
    await Promise.race([once(page,'close'),once(app,'close')])
  }
}catch{
  process.exitCode=1
  if(!interrupted){
    console.error('Could not '+stage+'. Check the model and local Hermes build.')
  }
}finally{
  await app?.close().catch(()=>{})
  await closeGateway()
}
