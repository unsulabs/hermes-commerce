// Offline conversion of a trusted live-1 archive to a reviewed Desktop recovery point.
// No connection string, SQL, grants, functions or schema from the archive are executed.
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile} from 'node:fs/promises'
import {isAbsolute, join} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {isDeepStrictEqual} from 'node:util'
import pg from 'pg'
import {migrate,migrationFiles,desktopState} from '../apps/api/dist/database.js'
import {snapshotCommerce} from '../apps/api/dist/commerce-recovery.js'

const project=fileURLToPath(new URL('../',import.meta.url))
const hash=b=>createHash('sha256').update(b).digest('hex')
const excluded=['sessions','auth_challenges','refresh_tokens','live_backup_parts']
const limit=256*1024*1024
const check=(condition,code)=>{if(!condition)throw Error(code)}
const tableNames=async db=>(await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY 1")).rows.map(r=>r.tablename)
const tool=(name,args,env={},input)=>execFileSync(name,args,{env:{PATH:process.env.PATH,...env},
  input,stdio:['pipe','pipe','pipe'],timeout:240000,maxBuffer:limit})

async function privateFile(file,metadataOnly=false){
  const s=await lstat(file)
  check(isAbsolute(file)&&file===await realpath(file)&&!file.startsWith(project)&&s.isFile()&&s.nlink===1&&
    s.uid===process.getuid()&&!(s.mode&0o077)&&s.size>0&&s.size<=limit,'PRIVATE_INPUT_REQUIRED')
  if(!metadataOnly)return readFile(file)
}

// Never use the supplied dump to establish the destination schema. Rebuild the
// historical application tables from the first twelve checked-in migrations.
export async function legacySchema(pool,tmp){
  const dir=join(tmp,'legacy')
  await mkdir(dir,{mode:0o700})
  const migrations=await migrationFiles()
  const files=migrations.slice(0,12)
  check(files.length===12&&files[11].name==='012_piece_sales.sql','LEGACY_SCHEMA')
  for(const f of files)await writeFile(join(dir,f.name),f.sql,{flag:'wx',mode:0o600})
  await migrate(pool,'production',pathToFileURL(dir+'/'))
  // The legacy opening procedure added this column outside its migration history.
  // Recreate the same constraint using only the local, reviewed schema.
  const archive=migrations.find(f=>f.name==='021_ticket_archive.sql')
  check(archive,'ARCHIVE_SCHEMA_REQUIRED')
  await pool.query(archive.sql)
  await pool.query(`
    CREATE TABLE opening_admins(business_id uuid REFERENCES businesses(id),email text,user_id uuid REFERENCES users(id),
      PRIMARY KEY(business_id,email), UNIQUE(business_id,user_id));
    CREATE TABLE pilot_images(business_id uuid REFERENCES businesses(id),sha text,content bytea NOT NULL,
      PRIMARY KEY(business_id,sha));
    CREATE TABLE pilot_objects(business_id uuid REFERENCES businesses(id),sha text,bytes integer NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),verified boolean NOT NULL DEFAULT false,PRIMARY KEY(business_id,sha));
    CREATE TABLE live_backup_parts(business_id uuid REFERENCES businesses(id),sha text,bytes integer NOT NULL,
      PRIMARY KEY(business_id,sha))`)
}

export async function inventory(db){
  await db.query("SET TIME ZONE 'UTC'")
  const names=await tableNames(db)
  check(names.every(t=>/^[a-z_]+$/.test(t))&&excluded.every(t=>names.includes(t)),'UNEXPECTED_SCHEMA')
  for(const t of excluded)check(!(await db.query('SELECT 1 FROM '+t+' LIMIT 1')).rowCount,'SESSION_PRESENT')
  // Match the row fingerprints in live-1 exactly. The envelope is authenticated
  // separately by an independent SHA-256 and age before reading the dump.
  const contents=(await db.query(names.filter(t=>!excluded.includes(t)).map(t=>
    `SELECT '${t}' AS name,count(*) AS n,md5(string_agg(h,'' ORDER BY h COLLATE "C")) AS fingerprint
      FROM (SELECT md5(to_jsonb(x)::text) h FROM public."${t}" x) a`).join(' UNION ALL '))).rows
  const photos=(await db.query('SELECT business_id,sha,bytes,verified FROM pilot_objects ORDER BY business_id,sha')).rows
  return {contents:contents.sort((a,b)=>a.name.localeCompare(b.name)),photos}
}

async function loadRows(client,sql){
  const names=new Set(await tableNames(client))
  const layout=(await client.query(`SELECT table_name, array_agg(column_name::text ORDER BY ordinal_position) cols
    FROM information_schema.columns WHERE table_schema='public' GROUP BY table_name`)).rows
  const lines=sql.split('\n')
  const frames=[]
  for(let n=0;n<lines.length;n++){
    if(!lines[n].startsWith('COPY '))continue
    const match=/^COPY public\.([a-z_]+) \((["a-z0-9_, ]+)\) FROM stdin;$/.exec(lines[n])
    check(match&&names.delete(match[1]),'INVALID_TABLE')
    const fields=match[2].split(', ').map(s=>s.replace(/^"([a-z0-9_]+)"$/,'$1'))
    check(fields.every(s=>/^[a-z_][a-z_0-9]*$/.test(s)),'INVALID_COLUMN')
    check(isDeepStrictEqual(fields,layout.find(r=>r.table_name===match[1])?.cols),'SOURCE_COLUMNS_MISMATCH')
    const start=++n
    while(n<lines.length&&lines[n]!=='\\.')n++
    check(n<lines.length,'INCOMPLETE_COPY')
    if(n>start)frames.push({table:match[1],fields,start,end:n})
  }
  check([...names].every(t=>excluded.includes(t)),'INCOMPLETE_TABLE_SET')
  for(const {table,fields,start,end} of frames){
    // Send untrusted content only as COPY data frames, never as psql commands.
    await new Promise((resolve,reject)=>{
      const query=new pg.Query('COPY public."'+table+'" ("'+fields.join('","')+'") FROM STDIN',[],
        e=>e?reject(e):resolve())
      query.handleCopyInResponse=conn=>{
        conn.sendCopyFromChunk(Buffer.from(lines.slice(start,end).join('\n')+'\n'))
        conn.endCopyFrom()
      }
      client.query(query)
    })
  }
}

async function originals(db,archive,media,business){
  const dir=join(media,business)
  await mkdir(dir,{recursive:true,mode:0o700})
  const seen=new Set()
  async function put(b,sha,bytes){
    check(b===business&&bytes.length>0&&bytes.length<=15728640&&hash(bytes)===sha,'ORIGINAL_MISMATCH')
    if(!seen.has(sha))await writeFile(join(dir,sha),bytes,{flag:'wx',mode:0o600})
    seen.add(sha)
  }
  for(const [i,p] of archive.state.photos.entries()){
    const bytes=Buffer.from(archive.images[i],'base64')
    check(p.verified&&bytes.length===p.bytes,'ORIGINAL_MISSING')
    await put(p.business_id,p.sha,bytes)
  }
  for(const r of (await db.query('SELECT * FROM pilot_images')).rows)await put(r.business_id,r.sha,r.content)
  const images=await db.query('SELECT DISTINCT business_id,sha256 FROM document_images')
  check(images.rows.every(r=>r.business_id===business&&seen.has(r.sha256)),'BROKEN_REFERENCE')
  return seen.size-images.rowCount
}

export async function convert({archive,identity,digest,root,instance,bin},scratch='/tmp'){
  check(isAbsolute(bin)&&/^[a-f0-9]{64}$/.test(digest),'INVALID_PARAMETERS')
  const state=await desktopState(root,instance)
  check(state.name==='negocio'&&!root.startsWith(project),'FRESH_DESKTOP_REQUIRED')
  const backups=join(root,'backups')
  await state.guard(backups,true)
  const bytes=await privateFile(archive)
  check(hash(bytes)===digest,'ARCHIVE_MISMATCH')
  await privateFile(identity,true)
  const x=JSON.parse(tool('age',['-d','-i',identity],{},bytes))
  check(x.format==='live-1'&&Number.isFinite(Date.parse(x.date))&&Array.isArray(x.images)&&
    x.images.length===x.state.photos.length&&Array.isArray(x.state.contents),'INVALID_FORMAT')
  const tmp=await mkdtemp(join(scratch,'hc-import-'))
  const data=join(tmp,'pg'),media=join(tmp,'media')
  const opts={host:tmp,port:55519,user:'hc_offline',max:1,connectionTimeoutMillis:5000}
  const env={PGHOST:tmp,PGPORT:String(opts.port),PGUSER:opts.user}
  const run=(name,args,input)=>tool(join(bin,name),args,env,input)
  const ctl=(...args)=>run('pg_ctl',['-D',data,'-w',...args])
  let started=false
  try{
    check(/^\/[a-zA-Z0-9_./-]+$/.test(tmp)&&tmp.length<80,'PRIVATE_SOCKET')
    run('initdb',['-D',data,'-U',opts.user,'--auth-local=trust','--auth-host=reject','--no-locale','-E','UTF8'])
    ctl('-l',join(tmp,'log'),'-o',"-k "+tmp+" -p "+opts.port+" -h ''",'start')
    started=true
    const source=new pg.Pool({...opts,database:'postgres'})
    try{await legacySchema(source,tmp)}finally{await source.end()}
    const trusted=run('pg_dump',['-Fc','--schema-only','--no-owner','--no-acl','postgres'])
    run('createdb',['-T','template0','negocio'])
    const schema=section=>run('pg_restore',['--section='+section,'--exit-on-error','--single-transaction',
      '--no-owner','--no-acl','-d','negocio'],trusted)
    schema('pre-data')
    const pool=new pg.Pool({...opts,database:'negocio'})
    try{
      const input=run('pg_restore',['--data-only','--no-owner','--no-acl','-f','-'],Buffer.from(x.dump,'base64'))
      const client=await pool.connect()
      try{await loadRows(client,new TextDecoder('utf-8',{fatal:true}).decode(input))}finally{client.release()}
      schema('post-data')
      const actual=await inventory(pool)
      check(isDeepStrictEqual(actual,x.state),'TABLE_MISMATCH')
      const {rows}=await pool.query(`SELECT id,name,recovery_state FROM businesses`)
      check(rows.length===1&&rows[0].recovery_state==='ready'&&rows[0].name.length<=120,'BUSINESS_MISMATCH')
      const {id,name}=rows[0]
      const admins=(await pool.query(`SELECT user_id FROM memberships m JOIN users u ON u.id=m.user_id
        WHERE m.business_id=$1 AND m.active AND u.active AND role='admin' ORDER BY user_id`,[id])).rows
      check(admins.length>0,'NO_ACTIVE_ADMIN')
      const unlinked=await originals(pool,x,media,id)
      check((await pool.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n===12,'UNSUPPORTED_SCHEMA')
      // Keep an exact copy through the transition to migration 021. No consumer
      // can see the temporary representation in this disposable cluster.
      await pool.query(`
        DROP TABLE opening_admins,live_backup_parts,pilot_images,pilot_objects;
        CREATE TABLE source_documents AS TABLE documents;
        ALTER TABLE documents DROP CONSTRAINT documents_purpose_check, DROP COLUMN ticket_date;
        UPDATE documents SET purpose='voucher' WHERE purpose='archive';
        ALTER TABLE documents ADD CONSTRAINT documents_purpose_check
          CHECK (purpose IN ('sale','purchase','voucher','transfer'))`)
      await migrate(pool,'production')
      await pool.query(`UPDATE documents d SET purpose=s.purpose,ticket_date=s.ticket_date
        FROM source_documents s WHERE d.business_id=s.business_id AND d.id=s.id AND s.purpose='archive'`)
      check(!(await pool.query(`(TABLE source_documents EXCEPT ALL TABLE documents)
        UNION ALL (TABLE documents EXCEPT ALL TABLE source_documents)`)).rowCount,'ARCHIVE_MISMATCH')
      await pool.query('DROP TABLE source_documents')
      await pool.query('INSERT INTO hc_profiles(business_id,instance,profile) VALUES($1,$2,$3)',
        [id,instance,{name,sector:'carniceria',tone:'breve',alerts:false,onboarded:false}])
      const url='postgresql://hc_offline@localhost:'+opts.port+'/negocio?host='+encodeURIComponent(tmp)
      // Stage separately so the existing store's latest.json and backup history
      // are never replaced or marked as reconciled by a new import.
      const directory=await mkdtemp(join(backups,'.import-'))
      try{
        const result=await snapshotCommerce({url,instance,directory,media,bin,purpose:'production'})
        const report={format:'desktop-import-1',businessId:id,sourceDate:x.date,sourceDigest:digest,tables:actual.contents.length,
          unlinkedOriginalsInSource:unlinked,adminIds:admins.map(a=>a.user_id),instance,...result,
          status:'REVIEW_REQUIRED'}
        await writeFile(join(directory,result.id,'import.json'),JSON.stringify(report,null,2),{flag:'wx',mode:0o600})
        await rename(join(directory,result.id),join(backups,result.id))
        return report
      }finally{await rm(directory,{recursive:true,force:true})}
    }finally{await pool.end()}
  }finally{
    if(started)ctl('stop','-m','fast')
    await rm(tmp,{recursive:true,force:true})
  }
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  process.umask(0o077)
  try{
    check(process.argv.length===3,'PRIVATE_CONFIG_REQUIRED')
    const {archive,identity,digest,root,instance}=JSON.parse(await privateFile(process.argv[2]))
    const result=await convert({archive,identity,digest,root,instance,bin:process.env.HC_PG_BIN})
    console.log(JSON.stringify({id:result.id,expectedDigest:result.expectedDigest,status:result.status}))
  }catch(error){
    console.error('Import stopped.',/^[A-Z_]+$/.test(error.message)?error.message:'CHECK_INPUT')
    process.exitCode=1
  }
}
