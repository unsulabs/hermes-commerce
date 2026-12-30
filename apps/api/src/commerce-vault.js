// Local maintenance only. Each file uses an independent GCM nonce and authenticated position.
import {randomBytes,createCipheriv,createDecipheriv,createHash} from 'node:crypto'
import {createReadStream,createWriteStream} from 'node:fs'
import {appendFile,lstat,mkdir,mkdtemp,open,readFile,realpath,rename,rm,writeFile} from 'node:fs/promises'
import {isAbsolute,join,dirname,sep} from 'node:path'
import {pipeline} from 'node:stream/promises'
import {uuid} from './operations.js'
import {recordCut} from './recovery-status.js'

const check=(value,msg)=>{if(!value)throw Error(msg)}
const prefix=Buffer.from('HCV1')

// An authenticated external cut keeps its original identity until the operator
// has reconciled it. Only a named production business can be adopted.
export function sourceInstance(opts) {
  if(opts.sourceInstance===undefined&&opts.adoptBusiness===undefined)return opts.instance
  const origin=opts.sourceInstance??opts.instance
  check(opts.purpose==='production'&&/^[a-f0-9]{32}$/.test(origin)&&
    /^[a-f0-9]{32}$/.test(opts.instance)&&uuid(opts.adoptBusiness)===opts.adoptBusiness,'INVALID_ADOPTION')
  return origin
}
async function privateObject(path,folder=false){
  const stat=await lstat(path)
  check(isAbsolute(path)&&(folder?stat.isDirectory():stat.isFile())&&stat.uid===process.getuid()&&!(stat.mode&0o077),'PRIVATE_PATH_REQUIRED')
  return stat
}
export async function checksum(file){
  const hash=createHash('sha256')
  for await(const part of createReadStream(file))hash.update(part)
  return hash.digest('hex')
}
export async function createVaultKey({keyFile,vault,directory}){
  const folder=await privateObject(dirname(keyFile),true)
  if(vault){
    const dest=await privateObject(vault,true)
    check(folder.dev!==dest.dev,'SEPARATE_KEY_REQUIRED')
    const keyDir=await realpath(dirname(keyFile))
    const local=await realpath(directory)
    check(keyDir!==local&&!keyDir.startsWith(local+sep),'SEPARATE_PATHS_REQUIRED')
  }
  await writeFile(keyFile,randomBytes(32),{mode:0o600,flag:'wx'})
  return {created:true}
}

export async function transfer(source,target,key,context,encrypt){
  const stat=await lstat(source)
  check(stat.isFile()&&stat.size>0,'INVALID_BACKUP_FILE')
  const aad=Buffer.from('commerce/1/'+context)
  if(encrypt){
    const iv=randomBytes(12)
    const cipher=createCipheriv('aes-256-gcm',key,iv)
    cipher.setAAD(aad)
    await writeFile(target,Buffer.concat([prefix,iv]),{flag:'wx',mode:0o600})
    await pipeline(createReadStream(source),cipher,createWriteStream(target,{flags:'a'}))
    await appendFile(target,cipher.getAuthTag())
  }else{
    check(stat.size>32,'INVALID_ENVELOPE')
    const f=await open(source,'r')
    const header=Buffer.alloc(16),tag=Buffer.alloc(16)
    try{
      await f.read(header,0,16,0)
      await f.read(tag,0,16,stat.size-16)
    }finally{await f.close()}
    check(header.subarray(0,4).equals(prefix),'INVALID_ENVELOPE')
    const cipher=createDecipheriv('aes-256-gcm',key,header.subarray(4),{authTagLength:16})
    cipher.setAAD(aad)
    cipher.setAuthTag(tag)
    const output=target?createWriteStream(target,{flags:'wx',mode:0o600}):createHash('sha256')
    await pipeline(createReadStream(source,{start:16,end:stat.size-17}),cipher,output)
    if(!target)return output.digest('hex')
  }
}

export async function validateVault(opts){
  const {directory,vault,keyFile}=opts
  const disk=await privateObject(vault,true)
  const local=await privateObject(directory,true)
  const keyStat=await privateObject(keyFile)
  check(keyStat.size===32&&keyStat.nlink===1,'INVALID_RECOVERY_KEY')
  const [a,b,k]=await Promise.all([directory,vault,keyFile].map(p=>realpath(p)))
  check(a!==b&&!a.startsWith(b+sep)&&!b.startsWith(a+sep)&&!k.startsWith(a+sep)&&!k.startsWith(b+sep),'SEPARATE_PATHS_REQUIRED')
  const secondVolume=disk.dev!==local.dev
  if(secondVolume)check(keyStat.dev!==disk.dev,'SEPARATE_KEY_REQUIRED')
  if(!secondVolume){
    const lab=process.env.TEST_ARTIFACT_DIR
    check((opts.purpose??'test')==='test'&&opts.simulateVolume===true&&lab&&/^\/tmp\/hc\.[\w]+\/artifacts$/.test(lab),'SECOND_VOLUME_REQUIRED')
    const isolated=await realpath(lab)
    check([a,b,k].every(p=>p.startsWith(isolated+sep)),'SECOND_VOLUME_REQUIRED')
  }
  return {secondVolume}
}

// Never extract directory names from the archive. Only IDs and hashes from the validated manifest are accepted.
async function archive(opts,encrypt){
  const {directory,vault,keyFile,expectedDigest}=opts,id=uuid(opts.id)
  const instance=sourceInstance(opts)
  check(!encrypt||opts.adoptBusiness===undefined,'INVALID_ADOPTION')
  const {secondVolume}=await validateVault(opts)
  const key=await readFile(keyFile)
  check(key.length===32,'INVALID_RECOVERY_KEY')
  const origin=join(encrypt?directory:vault,id)
  const destination=encrypt?vault:directory
  await privateObject(origin,true)
  const staging=await mkdtemp(join(destination,'.hc-'))
  const files=encrypt?origin:staging
  let index=0
  async function copy(relative,expected){
    const path=join(files,relative)
    const sealed=join(encrypt?staging:origin,String(index))
    const context=id+'/'+index++
    if(encrypt)await transfer(path,sealed,key,context,true)
    else await transfer(sealed,path,key,context,false)
    check(await checksum(path)===expected,'BACKUP_FILE_MISMATCH')
    if(encrypt){
      // Read the encrypted output back, including its authentication tag, before publishing the copy.
      check(await transfer(sealed,null,key,context,false)===expected,'VAULT_VERIFICATION_FAILED')
    }
  }
  try{
    await copy('commerce.json',expectedDigest)
    const evidence=JSON.parse(await readFile(join(files,'commerce.json')))
    check(evidence.id===id&&evidence.instance===instance,'INSTANCE_MISMATCH')
    check(opts.adoptBusiness===undefined||evidence.businessId===opts.adoptBusiness,'BUSINESS_MISMATCH')
    const purpose=opts.purpose??'test'
    check(['production','test'].includes(purpose)&&(evidence.purpose??'test')===purpose,'DATABASE_PURPOSE_MISMATCH')
    await copy('manifest.json',evidence.manifest)
    const manifest=JSON.parse(await readFile(join(files,'manifest.json')))
    check(manifest.id===id&&manifest.purpose===purpose,'INVALID_MANIFEST')
    await copy('business.dump',manifest.sha256)
    for(const {business_id,sha256} of manifest.images){
      check(uuid(business_id)===evidence.businessId&&/^[0-9a-f]{64}$/.test(sha256),'INVALID_IMAGE')
      if(!encrypt)await mkdir(join(files,'media',business_id),{mode:0o700,recursive:true})
      await copy(join('media',business_id,sha256),sha256)
    }
    await rename(staging,join(destination,id))
    if(encrypt&&secondVolume)await recordCut(directory,opts,true)
    return {id,files:index,secondVolume,verified:true}
  }finally{
    key.fill(0)
    await rm(staging,{recursive:true,force:true})
  }
}
export const sealCommerce=opts=>archive(opts,true)
export const unsealCommerce=opts=>archive(opts,false)
