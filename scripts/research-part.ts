import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {join,dirname,resolve} from 'node:path'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {parseRequest,type UserEvidence} from '../src/agents/research/request.ts'
import {extractFacts} from '../src/agents/research/extract.ts'
import {reviewFacts,requiredFields} from '../src/agents/research/review.ts'
import {cacheDocument} from '../src/agents/research/fetch.ts'

import {readShtDocument} from '../src/agents/research/review.ts'
import {sensorSource} from '../src/agents/sht40.ts'

const [flag,file,outFlag,out,...extra]=process.argv.slice(2)
if(flag==='--sht-document'&&file&&outFlag==='--out'&&out&&!extra.length){
  const facts=readShtDocument(file)
  mkdirSync(out)
  writeFileSync(join(out,'source.pdf'),readFileSync(file))
  writeFileSync(join(out,'research.json'),JSON.stringify({facts,source:sensorSource,mode:'import',manual:['bypassNF'],scope:'standard-mode'}))
  const manifest=Object.fromEntries(['research.json','source.pdf'].map(name=>{
    const data=readFileSync(join(out,name))
    return [name,{bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')}]
  }))
  writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest))
  process.exit(0)
}
if(flag!=='--request'||!file||outFlag!=='--out'||!out||(extra.length&&!(extra.length===2&&extra[0]==='--online')))throw Error('参数错误，联网需 --online 系列名')
const root=dirname(resolve(file))
const read=(name:string)=>JSON.parse(readFileSync(join(root,name),'utf8'))
const user:UserEvidence[]=read('user-evidence.json')
const r=parseRequest(JSON.parse(readFileSync(file,'utf8')),new Map(user.map(e=>[e.id,'user'])),user)
if(!r.ok)throw Error('需求未核实')
const request=r.value
import {discover} from '../src/agents/research/discover.ts'
import {fetchOfficial} from '../src/agents/research/fetch.ts'
const online=extra[0]==='--online'
mkdirSync(out)
let document,bytes:Buffer
if(online){
  const family=extra[1]
  const mpn=request.target.fact.value,pkg=request.package.fact.value
  if(!mpn||!pkg||request.manufacturer.fact.value!=='TI'||![family,mpn].every(s=>/^[A-Za-z0-9-]+$/.test(s)))throw Error('需要 TI 系列、精确订货号和封装')
  const hosts=['www.ti.com'],identity={manufacturer:'TI',mpn,package:pkg}
  const url='https://www.ti.com/product/'+family+'/part-details/'+mpn
  const candidates=await discover(identity,[{manufacturer:'TI',url,hosts,format:'ti'}],async link=>{
    const result=await fetchOfficial(link,{hosts,online,pdf:false})
    writeFileSync(join(out,'index.html'),result.bytes)
    return result.bytes.toString()
  })
  if(!candidates.ok)throw Error('未找到匹配订货行')
  const selected=candidates.value[0]
  const response=await fetchOfficial(selected.url,{hosts,online,pdf:true})
  bytes=response.bytes
  const sha256=createHash('sha256').update(bytes).digest('hex')
  document={id:sha256,identity,sourceUrl:selected.url,finalUrl:response.finalUrl,revision:null,
    sha256,bytes:bytes.length,fetchedAt:new Date().toISOString(),parserVersion:'1'}
}else{
  document=read('document.json')
  bytes=readFileSync(join(root,'source.pdf'))
}
if(bytes.length!==document.bytes||createHash('sha256').update(bytes).digest('hex')!==document.sha256)throw Error('资料已变化')

const cached=cacheDocument(bytes,document,out)
const pages=JSON.parse(execFileSync('uv',['run','--offline','--with','pypdf==7.4.2','python',
 join(import.meta.dirname,'research-pages.py'),cached.path],{timeout:35000,maxBuffer:16000000,encoding:'utf8'}))
const result=extractFacts(document.identity,document,pages,'|')
const review=result.ok?reviewFacts(request,result.value,[document],requiredFields(request.kind)):{ready:false,issues:result.issues}
writeFileSync(join(out,'research.json'),JSON.stringify({request,document,result,review,mode:online?'automatic':'import'}))
if(!review.ready)process.exitCode=1
const files:Record<string,unknown>={}
for(const name of ['research.json',...(online?['index.html']:[]),document.sha256]){
 const data=readFileSync(join(out,name))
 files[name]={bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')}
}
writeFileSync(join(out,'manifest.json'),JSON.stringify({taskId:request.taskId,revision:request.revision,files}))
