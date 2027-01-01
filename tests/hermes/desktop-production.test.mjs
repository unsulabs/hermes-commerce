import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {mkdir,realpath,writeFile,readFile} from 'node:fs/promises'
import {join} from 'node:path'

// Never use an installed shop. This test provisions a disposable Unix-only cluster.
test('Desktop purpose isolation, empty migration and recovery with a new credential',async t=>{
  assert.match(process.env.TEST_ARTIFACT_DIR,/^\/tmp\/hc\.\w+\/artifacts$/)
  const root=join(await realpath(process.env.TEST_ARTIFACT_DIR),'hc-desktop')
  const file=name=>join(root,name)
  const save=(name,data)=>writeFile(file(name),data,{mode:0o600})
  const token=()=>randomBytes(32).toString('hex')
  const instance=token().slice(0,32),password=token(),owner=token(),runtime=token()
  await mkdir(root,{mode:0o700})
  for(const dir of ['home','media','backups','socket'])await mkdir(file(dir),{mode:0o700})
  await save('desktop-production.id','hermes-comercio-desktop-v1')
  await save('state.json',JSON.stringify({ID:instance,Port:54321}))
  await save('hc_admin.secret',password)
  await save('hc_owner.secret',owner)
  await save('hc_runtime.secret',runtime)
  const cluster=file('pgdata')
  execFileSync('initdb',['-D',cluster,'-U','hc_admin','--pwfile='+file('hc_admin.secret'),
    '--auth-local=scram-sha-256','--auth-host=reject','--no-locale','-E','UTF8'])
  execFileSync('pg_ctl',['-D',cluster,'-l',file('log'),'-o',"-k "+file('socket')+" -p 5432 -h ''",'-w','start'])
  t.after(()=>execFileSync('pg_ctl',['-D',cluster,'-m','fast','-w','stop']))
  const sql=(database,input)=>execFileSync('psql',['-X','-w','-h',file('socket'),'-p','5432',
    '-U','hc_admin','-d',database,'-v','ON_ERROR_STOP=1','-qAt'],{
      env:{PATH:process.env.PATH,PGPASSWORD:password},input,encoding:'utf8'}).trim()
  sql('postgres',`CREATE ROLE hc_owner LOGIN PASSWORD '${owner}';
    CREATE ROLE hc_runtime LOGIN PASSWORD '${runtime}'; CREATE DATABASE negocio OWNER hc_owner;`)
  const env={HOME:file('home'),PATH:process.env.PATH,APP_ENV:'production',HC_PURPOSE:'production',
    HC_TOKEN:token(),HC_INSTANCE_ID:instance,DATABASE_PURPOSE:'production',API_HOST:'127.0.0.1',API_PORT:'54321',
    PRIVATE_MEDIA_ROOT:file('media'),PRIVATE_BACKUP_ROOT:file('backups'),
    DATABASE_URL:'postgresql://hc_owner:'+owner+'@localhost:5432/negocio?host='+encodeURIComponent(file('socket'))}
  function run(name,args,override={}){
    return execFileSync(process.execPath,['--require','./scripts/offline.cjs','apps/api/dist/'+name+'.js',...args],
      {env:{...env,...override},encoding:'utf8',stdio:'pipe'})
  }
  const migrate=extra=>run('comercio',['migrate'],extra)
  assert.throws(()=>migrate({HC_PURPOSE:'test'}),/DATABASE_PURPOSE_MISMATCH/)
  assert.throws(()=>migrate({HC_INSTANCE_ID:token().slice(0,32)}),/INSTANCE_MISMATCH/)
  assert.throws(()=>migrate({DATABASE_URL:env.DATABASE_URL+'&user=hc_admin'}),/UNSAFE_DATABASE_URL/)
  migrate()
  assert.equal(sql('negocio','SELECT purpose FROM database_identity'),'production')
  assert.equal(sql('negocio','SELECT count(*) FROM checkout_sales'),'0')
  const adminId=sql('negocio','SELECT user_id FROM hc_devices')
  async function maintain(action,options={}){
    await save('recovery.json',JSON.stringify({root,instance,...options}))
    return JSON.parse(run('commerce-recovery',[action,file('recovery.json')]))
  }
  await assert.rejects(maintain('snapshot',{purpose:'test'}),/DATABASE_PURPOSE_MISMATCH/)
  const copy=await maintain('snapshot')
  const {id,expectedDigest,businessId}=copy
  assert.equal(copy.adminId,adminId)
  assert.equal(copy.instance,instance)
  assert.equal(JSON.parse(await readFile(join(root,'backups',id,'commerce.json'))).purpose,'production')
  const {name,generation}=await maintain('restore',{id,expectedDigest,incident:'Synthetic snapshot'})
  assert.equal(sql(name,'SELECT recovery_state FROM businesses'),'review_required')
  assert.equal(sql(name,'SELECT count(*) FROM hc_devices WHERE revoked_at IS NULL'),'0')
  const result=await maintain('acknowledge',{id,expectedDigest,name,generation,adminId,reference:'Reconciled snapshot'})
  assert.equal(result.state,'ready')
  assert.notEqual(await readFile(join(result.credentials,adminId+'.secret'),'utf8'),env.HC_TOKEN)
  assert.equal(sql(name,'SELECT count(*) FROM hc_devices WHERE revoked_at IS NULL'),'1')

  // Simulate a newly provisioned installation in this disposable cluster.
  // Keep both original databases intact, including their original admin.
  const replacement=token().slice(0,32)
  sql('postgres','ALTER DATABASE negocio RENAME TO original; CREATE DATABASE negocio OWNER hc_owner;')
  await save('state.json',JSON.stringify({ID:replacement,Port:54321,Phase:'maintenance'}))
  migrate({HC_INSTANCE_ID:replacement,HC_TOKEN:token()})
  const move={id,expectedDigest,instance:replacement,sourceInstance:instance,adoptBusiness:businessId,incident:'Replacement installation'}
  await assert.rejects(maintain('restore',{...move,adoptBusiness:adminId}),/BUSINESS_MISMATCH/)
  sql('negocio',"UPDATE hc_profiles SET revision=2")
  await assert.rejects(maintain('restore',move),/EMPTY_DESKTOP_REQUIRED/)
  sql('negocio',"UPDATE hc_profiles SET revision=1")
  const moved=await maintain('restore',move)
  await maintain('acknowledge',{...move,name:moved.name,generation:moved.generation,adminId,
    prepareActivation:true,reference:'Authorized transfer'})
  const descriptor=JSON.parse(await readFile(file('recovered-target.json')))
  assert.equal(descriptor.adoptBusiness,businessId)
  assert.equal(descriptor.instance,replacement)
  assert.equal(sql(moved.name,'SELECT instance FROM hc_profiles'),replacement)
  assert.equal(sql('original','SELECT instance FROM hc_profiles'),instance)
})
