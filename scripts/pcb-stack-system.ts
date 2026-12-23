import {researchCommand} from '../src/agents/research/command.ts'
import {loadStackCopy} from './pcb-stack-receipts.ts'

// Keep the file importer outside the packaged core. An ID or a JSON seed alone cannot select a project.
const [probe,archive,request,factory,copy,...args]=process.argv.slice(2)
try{
  if(!copy||!args.length)throw Error('用法')
  const seed=loadStackCopy(probe,archive,request,factory,copy)
  await researchCommand(args,seed)
}catch(error){
  const message=error instanceof Error?error.message:''
  console.error(message==='STACK_COPY_RECEIPTS'?'叠层副本来源或回执不完整，未请求模型或写入工程':
    message.startsWith('用法')?'用法: node scripts/pcb-stack-system.ts 探测目录 原包目录 叠层条件 板厂资料 副本目录 需求 --online --system 系统条件 --draw 新目录 --pcb 第四版机械条件':
    '整板任务中断，请检查模型配置、工程和本地回执，禁止重放未核实的写入')
  process.exitCode=1
}
