import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {AUTO_ID} from '../design/recipes/typec-selection.ts';
import {checkLoads,compilePower} from './power-contract.ts';
import {runTypecReference,verifyReferenceRound} from './typec-reference.ts';
import {replayInput} from './typec-input.ts';
import {invoke,listSessions,runCli} from '../lceda/cli.ts';

export async function learnModules(dir:string) {
  const check=await verifyReferenceRound({dir,modelId:AUTO_ID});
  if(!check.ok) throw Error('无法复用未通过核验的工程：'+check.error.message);
  const spec=replayInput(dir,check.value.taskId);
  // Only optional behaviours transfer. Do not copy identifiers, codes or electrical limits.
  const prior={indicator:!!spec.indicator,filterCap:!!spec.filterCap};
  const sourceDigest=createHash('sha256').update(JSON.stringify([prior,check.value.files.map(f=>f.sha256)])).digest('hex');
  return {prior,sourceDigest};
}

export async function powerCommand(args:string[]) {
  const [file,...flags]=args;
  if(file && flags.length===1 && flags[0]==='--budget-only'){
    const {availableUw,demandUw,outputs}=checkLoads(JSON.parse(readFileSync(file,'utf8')));
    console.log(JSON.stringify({availableUw,demandUw,outputs,scope:'ideal-power-only'},null,2));
    return;
  }
  if(!file || flags.length%2) throw Error('power-plan <需求.json> [--from 已验收目录] [--build 新目录]');
  const options=new Map<string,string>();
  for(let i=0;i<flags.length;i+=2){
    const key=flags[i]!,path=flags[i+1]!;
    if(!['--from','--build'].includes(key)||options.has(key)||!path||path.startsWith('--')) throw Error('参数错误');
    options.set(key,resolve(path));
  }
  const input=JSON.parse(readFileSync(file,'utf8'));
  const source=options.get('--from'),dir=options.get('--build');
  const learned=source?await learnModules(source):undefined;
  const plan=compilePower(input,learned?.prior);
  console.log(JSON.stringify({...plan,sourceDigest:learned?.sourceDigest},null,2));
  if(!dir) return;
  if(existsSync(dir)) throw Error('请使用全新工程目录');
  const before=await listSessions();
  if(!before.ok || !Array.isArray(before.value)) throw Error('无法核对已有会话');
  const known=new Set(before.value.map((s:{sessionId:string})=>s.sessionId));
  try {
    const result=await runTypecReference({dir,modelId:AUTO_ID,provider:null,structured:{input,...learned}});
    if(!result.ok) throw Error(result.summary);
    const verified=await verifyReferenceRound({dir,modelId:AUTO_ID});
    if(!verified.ok) throw Error(verified.error.message);
    console.log('工程复核通过',dir);
  } finally {
    const snapshot=join(dir,'.wish/session.json');
    const project=existsSync(snapshot)?JSON.parse(readFileSync(snapshot,'utf8')).design?.workflow?.project:null;
    if(project?.sessionId && !known.has(project.sessionId)){
      const active=await invoke<string>(project.sessionId,
        'const p=await eda.dmt_Project.getCurrentProjectInfo();return p?.uuid || p?.projectUuid;');
      if(!active.ok || !project.projectId || active.value!==project.projectId) throw Error('工程身份变化，保留窗口');
      const closed=await runCli<{status:string}>(['session','close','--session',project.sessionId,'--destroy','true'],{retries:1});
      if(!closed.ok||closed.value?.status!=='closed') throw Error('关闭工程失败');
    }
  }
}
