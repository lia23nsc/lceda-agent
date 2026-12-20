import {verifyRun} from '../src/agents/research/verify.ts'
const [flag,root,...extra]=process.argv.slice(2)
if(flag!=='--run'||!root||extra.length)throw Error('需要 --run 和目录')
console.log(JSON.stringify(verifyRun(root)))
