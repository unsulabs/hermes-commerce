import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID as id,randomBytes,createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {lstat,rm,mkdtemp,readFile,mkdir,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import sharp from 'sharp'
import {databasePool,migrate} from '../../apps/api/dist/database.js'
import {commerceApp,provision} from '../../apps/api/dist/commerce-service.js'
import {snapshotCommerce,restoreCommerce,acknowledgeCommerce} from '../../apps/api/dist/commerce-recovery.js'
import {createVaultKey,sealCommerce,unsealCommerce} from '../../apps/api/dist/commerce-vault.js'
import {recoveryStatus} from '../../apps/api/dist/recovery-status.js'

test('Restore an encrypted snapshot on a separate cluster and rotate credentials',async t=>{
  const adminUrl=process.env.TEST_DATABASE_ADMIN_URL
  assert.match(adminUrl,/host=\/tmp\/hc\./)
  const base=await mkdtemp(join(process.env.TEST_ARTIFACT_DIR,'restore-hc-'))
  const media=join(base,'media'),directory=join(base,'backup'),mediaRoot=join(base,'restored')
  const targetUrl=new URL(adminUrl),socket=join(targetUrl.searchParams.get('host'),'restore')
  targetUrl.searchParams.set('host',socket)
  await mkdir(socket,{mode:0o700})
  const cluster=join(base,'destination')
  execFileSync('initdb',['-D',cluster,'--auth-local=trust','--auth-host=reject','--no-locale','-E','UTF8'])
  execFileSync('pg_ctl',['-D',cluster,'-l',join(base,'restore.log'),'-o',"-k "+socket+" -p 55436 -h ''",'-w','start'])
  t.after(()=>execFileSync('pg_ctl',['-D',cluster,'-m','fast','-w','stop']))
  await mkdir(media,{mode:0o700})
  const owner=databasePool(adminUrl)
  await owner.query('CREATE DATABASE negocio')
  const targetOwner=databasePool(targetUrl.href)
  const identifier=async pool=>(await pool.query('SELECT system_identifier FROM pg_control_system()')).rows[0].system_identifier
  assert.notEqual(await identifier(owner),await identifier(targetOwner))
  await targetOwner.query('CREATE ROLE hc_runtime LOGIN')
  await targetOwner.query('CREATE ROLE hc_owner LOGIN')
  await targetOwner.end()
  await owner.end()
  const url=new URL(adminUrl)
  url.pathname='/negocio'
  const db=databasePool(url.href),instance=randomBytes(16).toString('hex'),secret=randomBytes(32).toString('hex')
  await provision(db,'test',instance,secret)
  const app=await commerceApp(db,'test',instance,media)
  t.after(async()=>{await app.close();await db.end()})
  const {rows:[a]}=await db.query('SELECT business_id,user_id,generation FROM hc_devices')
  const staff=id(),prior=randomBytes(32).toString('hex')
  await db.query("INSERT INTO users(id,issuer,subject) VALUES($1,'local','cashier')",[staff])
  await db.query("INSERT INTO memberships(business_id,user_id,role) VALUES($1,$2,'cashier')",[a.business_id,staff])
  await db.query('INSERT INTO hc_devices VALUES($1,$2,$3,$4)',[createHash('sha256').update(prior).digest('hex'),a.business_id,staff,a.generation])
  async function call(path,payload,server=app,token=secret,status=200){
    const res=await server.inject({url:'/v1/hc'+path,method:payload?'POST':'GET',headers:{authorization:'Bearer '+token},payload})
    assert.equal(res.statusCode,status,path+' '+res.body.slice(0,120))
    return res.json()
  }
  const prepare=(type,payload,expectedVersions={},operationId=id())=>call('/prepare',{type,payload,expectedVersions,operationId,generation:a.generation})
  async function execute(...args){
    const {id}=await prepare(...args)
    return (await call('/confirm',{id})).result
  }
  const group=id(),location=id(),piece=id(),date='2026-12-01'
  await execute('group.create',{id:group,name:'Shop'})
  await execute('location.create',{id:location,name:'Counter'})
  await execute('product.create',{id:piece,name:'Pack',groupId:group,saleUnit:'piece',priceCentsPerKg:null,
    priceCentsPerPiece:'3500',active:true,aliases:[],reason:'Practice'})
  await execute('piece.opening',{productId:piece,reference:'I1',date,reason:'Practice',
    lines:[{locationId:location,pieces:18,condition:'ambient'}]},{product:1})
  const supplier=(await execute('supplier.save',{name:'Sample supplier'})).id
  await execute('purchase.receive',{supplier,date,reference:'C1',total:100000,lines:[
    {grams:12000,location,presentation:'bulk',species:'otro',condition:'ambient',cost:100000,
      source:null,newSource:{name:'Test coffee',zeroBefore:true},newProduct:{name:'Test coffee',group,price:24000}}
  ]},{supplier:1,[group]:1})
  const {day}=await execute('open',{opening:50000})
  const {checkout:s}=await call('/state')
  const lines=s.products.map(p=>{
    const l=s.stock.find(x=>x.source===p.sources[0])
    return {product:p.id,price:p.price,before:l.pieces??l.grams,productVersion:p.version,bindingVersion:p.binding_version,
      snapshot:[[l.lot,l.location_id,l.version]],...(p.id===piece?{pieces:2}:{grams:750})}
  })
  const png=await sharp({create:{width:50,height:50,channels:3,background:'white'}}).png().toBuffer()
  const document=id()
  await call('/capture',{purpose:'sale',id:document,operationId:id(),generation:a.generation,mime:'image/png',data:png.toString('base64')})
  const sale=id()
  await execute('sale',{day,lines,manual:true,draft:null,document,revision:2,dateReviewed:true,confirm:true,reviewTotal:25000,
    cash:25000,received:25000,netCash:25000,cashEntry:{net:25000,received:25000,change:0,delta:0},card:0,transfer:0},{},sale)
  const before=(await call('/state')).checkout
  const receipt=await call('/operations/'+sale)
  await execute('close',{day,expected:before.totals,counted:before.totals})
  const pending=await prepare('open',{opening:2000})
  const config={url:url.href,adminUrl,instance,directory,media,mediaRoot,bin:process.env.PG_BIN,incident:'Synthetic recovery exercise'}
  await assert.rejects(snapshotCommerce({...config,url:'postgresql://localhost/negocio'}),/LOCAL_SOCKET_REQUIRED/)
  const copy=await snapshotCommerce(config)
  assert.equal(copy.summary.grams,'11250')
  assert.equal(copy.summary.pieces,'16')
  assert.equal(copy.summary.closedCash,'75000')
  assert.equal(copy.summary.images,1)
  const status=await recoveryStatus(directory,media,{businessId:a.business_id,generation:a.generation,role:'admin'})
  assert.equal(status.backup,true)
  assert.equal(status.backupStatus.secondVolume,false)
  assert.equal((await recoveryStatus(directory,media,{businessId:a.business_id,generation:id(),role:'admin'})).backup,false)
  const vault=join(base,'second-medium'),keyFile=join(base,'offline.key'),newBackup=join(base,'new-backups')
  await mkdir(vault,{mode:0o700})
  await mkdir(newBackup,{mode:0o700})
  await createVaultKey({keyFile})
  const sealing={...config,...copy,vault,keyFile}
  await assert.rejects(sealCommerce(sealing),/SECOND_VOLUME_REQUIRED/)
  const workspace=join(process.cwd(),'.local-data')
  await mkdir(workspace,{recursive:true,mode:0o700})
  const folder=await lstat(workspace)
  assert.ok(folder.isDirectory() && folder.uid===process.getuid())
  const separate=folder.dev!==(await lstat(base)).dev
  if(separate){
    sealing.vault=await mkdtemp(join(workspace,'vault-test-'))
    t.after(()=>rm(sealing.vault,{recursive:true,force:true}))
  }else{
    sealing.simulateVolume=true
  }
  const encrypted=await sealCommerce(sealing)
  t.diagnostic('Separate volume verified by the operating system: '+encrypted.secondVolume)
  assert.deepEqual(encrypted,{id:copy.id,secondVolume:separate,verified:true,files:4})
  const portable={...sealing,directory:newBackup}
  const encryptedImage=join(sealing.vault,copy.id,'3')
  const sealed=await readFile(encryptedImage)
  assert.equal(sealed.includes(png),false)
  await writeFile(encryptedImage,sealed.subarray(0,sealed.length-1))
  await assert.rejects(unsealCommerce(portable))
  await writeFile(encryptedImage,sealed)
  await unsealCommerce(portable)
  config.directory=newBackup
  config.adminUrl=targetUrl.href
  await assert.rejects(restoreCommerce({...config,...copy,expectedDigest:'0'.repeat(64)}),/EVIDENCE_CHECKSUM_FAILED/)
  await execute('open',{opening:1000})
  const restored=await restoreCommerce({...config,...copy})
  assert.deepEqual(restored.summary,copy.summary)
  assert.notEqual(restored.generation,a.generation)
  const target=new URL(targetUrl.href)
  target.pathname='/'+restored.name
  const isolated=databasePool(target.href)
  const locked=await commerceApp(isolated,'test',instance,restored.media)
  t.after(async()=>{await locked.close();await isolated.end()})
  for(const token of [secret,prior])await call('/state',undefined,locked,token,401)
  assert.equal((await isolated.query('SELECT 1 FROM hc_devices WHERE revoked_at IS NULL')).rowCount,0)
  assert.equal((await isolated.query('SELECT 1 FROM hc_drafts WHERE used_at IS NULL AND expires_at>now()')).rowCount,0)
  const ack={...config,...copy,name:restored.name,generation:restored.generation,adminId:a.user_id,root:base,prepareActivation:true,
    operators:[staff],reference:'Reconciled sample snapshot with a subsequent shift'}
  await assert.rejects(acknowledgeCommerce({...ack,reference:''}),/REVIEW_REQUIRED/)
  await assert.rejects(acknowledgeCommerce({...ack,adminId:staff,operators:[]}),/INVALID_OPERATOR/)
  const file=join(restored.media,a.business_id,createHash('sha256').update(png).digest('hex'))
  await writeFile(file,'simulated damage')
  await assert.rejects(acknowledgeCommerce(ack),/IMAGE_CHECKSUM_FAILED/)
  await writeFile(file,png)
  await isolated.query('UPDATE piece_lots SET remaining=remaining-1')
  await assert.rejects(acknowledgeCommerce(ack),/LEDGER_MISMATCH/)
  await isolated.query('UPDATE piece_lots SET remaining=remaining+1')
  const result=await acknowledgeCommerce(ack)
  const selected=JSON.parse(await readFile(join(base,'recovered-target.json'),'utf8'))
  assert.deepEqual(selected,{name:restored.name,media:join(mediaRoot,restored.name),credentials:result.credentials,userId:a.user_id,generation:restored.generation,instance})
  target.searchParams.set('user','hc_owner')
  const migration=databasePool(target.href)
  await migrate(migration,'test')
  assert.equal((await migration.query("SELECT tableowner FROM pg_tables WHERE tablename='operations'")).rows[0].tableowner,'hc_owner')
  await migration.end()
  await assert.rejects(acknowledgeCommerce(ack),/INSTANCE_OR_STATE_MISMATCH/)
  const [newAdmin,newStaff]=await Promise.all(result.users.map(u=>readFile(join(result.credentials,u+'.secret'),'utf8')))
  target.searchParams.set('user','hc_runtime')
  const runtime=databasePool(target.href),service=await commerceApp(runtime,'test',instance,restored.media)
  t.after(async()=>{await service.close();await runtime.end()})
  for(const token of [secret,prior])await call('/state',undefined,service,token,401)
  assert.equal((await call('/state',undefined,service,newStaff)).role,'cashier')
  assert.deepEqual(await call('/operations/'+sale,undefined,service,newAdmin),receipt)
  assert.equal((await call('/documents/'+document,undefined,service,newAdmin)).data,png.toString('base64'))
  await call('/confirm',{id:pending.id},service,newAdmin,404)
  const state=await call('/state',undefined,service,newAdmin)
  assert.equal(state.checkout.day,null)
  assert.equal(state.checkout.closed.counted.cash,75000)
  assert.equal((await call('/state')).checkout.day.opening,1000)
  await call('/prepare',{type:'open',payload:{opening:0},generation:a.generation,operationId:id()},service,newAdmin,409)
  const next=await call('/prepare',{type:'open',payload:{opening:500},generation:state.generation,operationId:id()},service,newAdmin)
  await call('/confirm',{id:next.id},service,newAdmin)
  assert.equal((await call('/state',undefined,service,newStaff)).checkout.day.opening,500)
})
