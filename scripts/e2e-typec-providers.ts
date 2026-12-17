import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listSessions } from '../src/lceda/cli.ts';

const root = resolve(process.argv[2] ?? 'projects/provider-runs',randomUUID());
const profiles = [
  {name:'dashscope',env:{WISH_PROVIDER:'qwen',WISH_MODEL:'qwen-flash'}},
  {name:'ollama',env:{WISH_PROVIDER:'compatible',WISH_MODEL:'qwen2.5:7b',
    WISH_OPENAI_BASE_URL:'http://127.0.0.1:11434/v1',WISH_OPENAI_KEY:'ollama'}},
];
async function active() {
  const result = await listSessions();
  if (!result.ok || !Array.isArray(result.value)) throw Error('Could not verify EDA sessions');
  return result.value.filter((s:{status:string})=>s.status==='alive').map((s:{sessionId:string})=>s.sessionId);
}
const projects = new Set<string>();
const tasks = new Set<string>();
mkdirSync(root,{recursive:true});
console.log(root);
for (const profile of profiles) {
  const before = await active();
  const folder = resolve(root,profile.name);
  const started = Date.now();
  const run = spawnSync(process.execPath,[fileURLToPath(new URL('./e2e-typec-agent.ts',import.meta.url)),folder,'--natural',
    ...(process.argv.includes('--filter-cap') ? ['--filter-cap'] : []),
    ...(process.argv.includes('--indicator') ? ['--indicator'] : [])],
    {env:{...process.env,...profile.env,WISH_TOOL_MODE:'native'},stdio:'inherit',windowsHide:true});
  const after = await active();
  if (after.some((id:string)=>!before.includes(id))) throw Error('New EDA window still active, stopping');
  if (run.status!==0) throw Error('Acceptance failed for '+profile.name);
  const dir = resolve(folder,readdirSync(folder)[0]!,'1');
  const read = (path:string)=>JSON.parse(readFileSync(resolve(dir,path),'utf8'));
  const flow = read('.wish/session.json').design.workflow;
  const input = read('requirements.json');
  if (tasks.has(flow.taskId) || projects.has(flow.project.projectId) || flow.taskId!==input.taskId)
    throw Error('Project isolation failed');
  projects.add(flow.project.projectId);
  tasks.add(flow.taskId);
  writeFileSync(resolve(folder,'acceptance.json'),JSON.stringify({task:flow.taskId,project:flow.project.projectId,
    model:input.model,mode:input.mode,thinking:input.thinking,stats:input.stats,modelMs:input.ms,
    elapsedMs:Date.now()-started,steps:flow.nextSeq,version:flow.version,status:flow.status},null,2));
}
