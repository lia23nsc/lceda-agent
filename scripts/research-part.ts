import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {join,dirname,resolve} from 'node:path'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {parseRequest,type UserEvidence} from '../src/agents/research/request.ts'
import {extractFacts} from '../src/agents/research/extract.ts'
import {reviewFacts,requiredFields} from '../src/agents/research/review.ts'
import {cacheDocument} from '../src/agents/research/fetch.ts'

const [flag,file,outFlag,out,...extra]=process.argv.slice(2)
if(flag!=='--request'||!file||outFlag!=='--out'||!out||extra.length)throw Error('仅支持已导入的离线资料，未配置真实厂商')
const root=dirname(resolve(file))
const read=(name:string)=>JSON.parse(readFileSync(join(root,name),'utf8'))
const user:UserEvidence[]=read('user-evidence.json')
const r=parseRequest(JSON.parse(readFileSync(file,'utf8')),new Map(user.map(e=>[e.id,'user'])),user)
if(!r.ok)throw Error('需求未核实')
const request=r.value
const document=read('document.json')
const bytes=readFileSync(join(root,'source.pdf'))
if(bytes.length!==document.bytes||createHash('sha256').update(bytes).digest('hex')!==document.sha256)throw Error('资料已变化')
mkdirSync(out)
const cached=cacheDocument(bytes,document,out)
const pages=JSON.parse(execFileSync('uv',['run','--offline','--with','pypdf==7.4.2','python',
 join(import.meta.dirname,'research-pages.py'),cached.path],{timeout:35000,maxBuffer:16000000,encoding:'utf8'}))
const result=extractFacts(document.identity,document,pages,'|')
const review=result.ok?reviewFacts(request,result.value,[document],requiredFields(request.kind)):{ready:false,issues:result.issues}
writeFileSync(join(out,'research.json'),JSON.stringify({request,document,result,review,mode:'import'}))
if(!review.ready)process.exitCode=1
