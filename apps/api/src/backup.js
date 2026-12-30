import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {createHash,randomUUID} from "node:crypto";
import {createReadStream} from "node:fs";
import {mkdir,copyFile,readFile,writeFile,realpath,stat} from "node:fs/promises";
import {join,isAbsolute,resolve} from "node:path";
import {assertDatabase,databasePool,migrate,desktopDatabase} from "./database.js";
import {beginRecovery} from "./recovery.js";
import {uuid,OperationError} from "./operations.js";
const run=promisify(execFile);
const check=(v,msg)=>{if(!v)throw new Error(msg)};
async function digest(file){
 const hash=createHash("sha256");
 for await(const part of createReadStream(file))hash.update(part);
 return hash.digest("hex");
}
async function tool(bin,name,url,args){
 const u=new URL(url);
 const env={PATH:process.env.PATH,PGDATABASE:decodeURIComponent(u.pathname.slice(1)),PGHOST:u.searchParams.get("host")||u.hostname,
   PGPORT:u.port||u.searchParams.get("port")||"5432",PGUSER:u.searchParams.get("user")||decodeURIComponent(u.username)||process.env.USER,
   PGPASSWORD:decodeURIComponent(u.password),PGSSLMODE:u.searchParams.get("sslmode")||"prefer"};
 try{await run(bin?join(bin,name):name,args,{env,timeout:900000})}catch{throw Error(name+"_FAILED")}
}
async function root(path){
 check(isAbsolute(path),"PRIVATE_PATH_REQUIRED");
 await mkdir(path,{recursive:true,mode:0o700});
 const dir=await realpath(path);
 check(!dir.startsWith(resolve(process.cwd()))&&((await stat(dir)).mode&0o077)===0,"PRIVATE_PATH_REQUIRED");
 return dir;
}
async function copyImages(rows,from,to){
 for(const r of rows){
   const business=uuid(r.business_id);
   check(/^[a-f0-9]{64}$/.test(r.sha256),"INVALID_IMAGE_KEY");
   await mkdir(join(to,business),{recursive:true,mode:0o700});
   const file=join(to,business,r.sha256);
   await copyFile(join(from,business,r.sha256),file,1);
   check((await digest(file))===r.sha256,"IMAGE_CHECKSUM_FAILED");
 }
}
const files="SELECT DISTINCT business_id,sha256 FROM document_images ORDER BY business_id,sha256";
export async function snapshot({url,purpose,media,directory,bin,actor,inspect}){
 const base=await root(directory),id=randomUUID(),folder=join(base,id);
 await mkdir(folder,{mode:0o700});
 const pool=databasePool(url),db=await pool.connect();
 try{
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  await assertDatabase(db,purpose);
  const businesses=(await db.query("SELECT id,recovery_state FROM businesses ORDER BY id")).rows;
  check(businesses.length>0&&businesses.every(r=>r.recovery_state==="ready"),"RECOVERY_REVIEW_REQUIRED");
  if(actor)check(businesses.length===1&&actor.businessId===businesses[0].id&&actor.role==="admin","FORBIDDEN");
  const token=(await db.query("SELECT pg_export_snapshot() AS token")).rows[0].token;
  if(inspect)await inspect(db);
  const images=(await db.query(files)).rows;
  const dump=join(folder,"business.dump");
  await tool(bin,"pg_dump",url,["--format=custom","--no-owner","--no-acl","--snapshot="+token,"--file="+dump]);
  await db.query("COMMIT");
  await copyImages(images,media,join(folder,"media"));
  const manifest={id,created:new Date().toISOString(),purpose,images,sha256:await digest(dump),actor:actor?.userId??null};
  await writeFile(join(folder,"manifest.json"),JSON.stringify(manifest),{flag:"wx",mode:0o600});
  return {id,images:images.length,created:manifest.created,digest:await digest(join(folder,"manifest.json"))};
 }catch(e){await db.query("ROLLBACK");throw e}
 finally{db.release();await pool.end()}
}
// Maintenance only. An operator must supply the independent digest of a trusted snapshot.
export async function restoreNew({adminUrl,directory,id,expectedDigest,mediaRoot,bin,purpose,incident,commerceOwner=false,desktopRoot,instance}){
 if(commerceOwner&&purpose!=="test"){
   check(purpose==="production"&&desktopRoot&&instance,"INVALID_RECOVERY_OWNER");
   const state=await desktopDatabase(desktopRoot,instance,new URL(adminUrl),"hc_admin");
   check(directory===join(desktopRoot,"backups")&&mediaRoot===join(desktopRoot,"restored"),"INVALID_TARGET");
   await state.guard(directory,true);
   await mkdir(mediaRoot,{recursive:true,mode:0o700});
   await state.guard(mediaRoot,true);
 }
 const folder=join(await root(directory),uuid(id)),file=join(folder,"manifest.json");
 check(await digest(file)===expectedDigest,"MANIFEST_CHECKSUM_FAILED");
 const m=JSON.parse(await readFile(file,"utf8")),dump=join(folder,"business.dump");
 check(m.id===id&&m.purpose===purpose&&await digest(dump)===m.sha256,"DUMP_CHECKSUM_FAILED");
 const name="carniceria_restore_"+randomUUID().replaceAll("-","");
 const media=join(await root(mediaRoot),name);
 await mkdir(media,{mode:0o700});
 await copyImages(m.images,join(folder,"media"),media);
 const owner=databasePool(adminUrl);
 try{await owner.query("CREATE DATABASE "+name+" TEMPLATE template0"+(commerceOwner?" OWNER hc_owner":""))}finally{await owner.end()}
 const url=new URL(adminUrl);url.pathname="/"+name;
 await tool(bin,"pg_restore",url.href,["--dbname="+name,...(commerceOwner?["--role=hc_owner"]:[]),"--no-owner","--no-acl","--exit-on-error","--single-transaction",dump]);
 const pool=databasePool(url.href);
 try{
   await migrate(pool,purpose);
   check(JSON.stringify((await pool.query(files)).rows)===JSON.stringify(m.images),"IMAGE_INDEX_MISMATCH");
   const generations=await beginRecovery(pool,purpose,incident);
   return {name,media,generations};
 }finally{await pool.end()}
}
