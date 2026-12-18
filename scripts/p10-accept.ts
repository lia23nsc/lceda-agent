import {mkdirSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import os from 'node:os';
import {syncBuiltinESMExports} from 'node:module';
import {isDeepStrictEqual} from 'node:util';

const root=resolve(import.meta.dirname,'..');
const dir=join(root,'round');
const home=join(root,'empty-home');
if(process.argv.length!==3 || !['--offline','--build'].includes(process.argv[2]!) ||
  ['library','parts','knowledge','rules','vendor','.git','round','empty-home'].some(name=>existsSync(join(root,name))))
  throw Error('请在独立新目录中运行，只复制 src、package.json、power-example.json 和 scripts/p10-accept.ts');
mkdirSync(home);
os.homedir=()=>home;
syncBuiltinESMExports();
delete process.env.WISH_AUTHORIZED_SOURCES;
let attempts=0;
globalThis.fetch=async()=>{attempts++;throw Error('Agent fetch disabled')};
const {powerCommand}=await import('../src/agents/power-command.ts');
const input=join(root,'power-example.json');
if(process.argv[2]==='--offline'){
  await powerCommand([input]);
  if(attempts) throw Error('Unexpected fetch');
  console.log('offline only');
}else{
  await powerCommand([input,'--build',dir]);
  const {powerReview}=await import('../src/agents/power-review.ts');
  const review=await powerReview(dir);
  const {eda,workflow}=JSON.parse(readFileSync(join(dir,'.wish/session.json'),'utf8')).design;
  const {invoke,listSessions,locateCli,runCli}=await import('../src/lceda/cli.ts');
  const {openFreshSession}=await import('../src/tools/eda.ts');
  const {listComponents,getPinGeometry}=await import('../src/lceda/workflow.ts');
  const sessions=await listSessions();
  if(!sessions.ok||!Array.isArray(sessions.value)||sessions.value.some((s:{sessionId:string;status:string})=>s.sessionId===eda.sessionId&&s.status!=='closed'))
    throw Error('上一个窗口尚未确认关闭');
  const cli=locateCli().path;
  if(!cli) throw Error('CLI unavailable');
  const id=await openFreshSession(cli);
  const identity='const p=await eda.dmt_Project.getCurrentProjectInfo();return p?.uuid || p?.projectUuid || "";';
  try{
    const opened=await invoke<boolean>(id,`
      const uuid=${JSON.stringify(eda.projectId)};
      return await eda.dmt_Project.openProject(uuid)===true &&
        await eda.dmt_Project.waitForReady(uuid,20000)===true;`,{retries:0});
    if(!opened.ok||!opened.value||(await invoke(id,identity)).value!==eda.projectId) throw Error('重开工程身份不符');
    const ctx={sessionId:id,projectId:eda.projectId,pageUuid:eda.pageUuid,
      schematicName:eda.schematicName,pageName:eda.pageName};
    const components=await listComponents(ctx);
    for(const part of Object.values(workflow.placed) as import('../src/agent/workflow-state.ts').Placement[]){
      const matches=components.filter(c=>c.designator===part.designator);
      if(matches.length!==1||matches[0]!.id!==part.componentId) throw Error('重开位号不一致 '+part.designator);
      const pins=await getPinGeometry(ctx,part.componentId);
      const actual=pins.map(p=>JSON.stringify([p.pinNumber,p.pinName])).sort();
      const expected=part.pins.map(p=>JSON.stringify([p.number,p.name])).sort();
      if(!isDeepStrictEqual(actual,expected)) throw Error('重开引脚不一致 '+part.designator);
    }
  }finally{
    const active=await invoke<string>(id,identity);
    const empty=active.ok&&!active.value&&(await invoke(id,'return await eda.dmt_Project.getReadyState()')).value==='notLoaded';
    if(!active.ok||(!empty&&active.value!==eda.projectId)) throw Error('窗口身份变化，保留窗口');
    const closed=await runCli<{status:string}>(['session','close','--session',id,'--destroy','true'],{retries:0});
    if(!closed.ok||closed.value?.status!=='closed') throw Error('重开窗口关闭失败');
  }
  writeFileSync(join(root,'review.json'),JSON.stringify({review,attempts,reopened:true},null,2),{flag:'wx'});
  const measured=review.checks.filter(c=>c.measured!==null);
  if(attempts||review.components!==8||review.nets!==5||measured.length!==7||
    review.checks.some(c=>c.status==='fail')||!review.padExits||review.padExits.diagonal||review.padExits.unknown)
    throw Error('双路工程证据不足，检查本地 review.json');
  console.log('双路工程、重开和测量证据核验完成。机械尺寸和电气阈值仍需独立核定。');
}
