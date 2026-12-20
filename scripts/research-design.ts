import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {runResearchDesign} from '../src/agents/research/run.ts'

const [mode,folder,flag,out,...extra]=process.argv.slice(2)
if(mode!=='--fixture'||flag!=='--out'||!folder||!out||extra.length)throw Error('当前仅支持离线模拟')
const read=(name:string)=>JSON.parse(readFileSync(join(folder,name),'utf8'))
const input=read('input.json'),receipts=read('receipts.json')
mkdirSync(out)
const report=await runResearchDesign(input,async(stage)=>{
 const record=receipts.shift()
 if(record?.stage!==stage)throw Error('回执顺序不符')
 return record.result
})
if(receipts.length)throw Error('存在未使用回执')
writeFileSync(join(out,'fixture.json'),JSON.stringify(report),{flag:'wx'})
import {createHash} from 'node:crypto'
import {verifyRun} from '../src/agents/research/verify.ts'
const manifest:Record<string,unknown>={}
writeFileSync(join(out,'reference.json'),readFileSync(join(folder,'reference.json')),{flag:'wx'})
for(const name of ['reference.json','fixture.json']){
 const bytes=readFileSync(join(out,name))
 manifest[name]={bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}
}
writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest),{flag:'wx'})
console.log(JSON.stringify(verifyRun(out)))
