
const {readFileSync,existsSync}=await import('node:fs')
const {join}=await import('node:path')
const {runCli,invoke,locateCli:findCli,listSessions}=await import('./core/src/lceda/cli.ts')
const {supported}=await import('./core/src/agents/typec-spec.ts')
const {compilePower}=await import('./core/src/agents/power-contract.ts')
const {runTypecReference,verifyReferenceRound}=await import('./core/src/agents/typec-reference.ts')
const {AUTO_ID}=await import('./core/src/design/recipes/typec-selection.ts')
const {powerReview}=await import('./core/src/agents/power-review.ts')
const {openFreshSession}=await import('./core/src/tools/eda.ts')
const {replayInput,verifyProfile}=await import('./core/src/agents/typec-input.ts')
const {resolveProvider,acceptanceModelId,loadLocalRefs}=await import('./core/src/agents/key-source.ts')

const {planDesign}=await import('./core/src/agents/open-design.ts')
const {schematic}=await import('./core/src/agents/open-schematic.ts')
const {f103Goal,f103Knowledge}=await import('./core/src/agents/f103.ts')
const {generateCircuit}=await import('./core/src/agents/circuit.ts')
import {execFileSync} from 'node:child_process'
import {basename} from 'node:path'
import {statSync} from 'node:fs'
function locateCli(){
 const path=process.env.LCEDA_CLI
 if(path){
  if(/^(lc|easy)eda-pro\.exe$/i.test(basename(path))&&statSync(path,{throwIfNoEntry:false})?.isFile())return {found:true,path}
  return {found:false,error:'请检查 LCEDA_CLI 的完整路径'}
 }
 const result=findCli()
 if(result.found)return result
 try{
  const script="Get-Process -Name lceda-pro,easyeda-pro -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -Unique | Select-Object -First 1"
  const detected=execFileSync('powershell.exe',['-NoProfile','-Command',script+'; exit 0'],{encoding:'utf8',windowsHide:true,timeout:8000,env:{SystemRoot:process.env.SystemRoot,PATH:process.env.PATH}}).trim()
  if(detected&&existsSync(detected)&&/^(lc|easy)eda-pro\.exe$/i.test(basename(detected))){
   process.env.LCEDA_CLI=detected
   return {found:true,path:detected}
  }
 }catch{}
 return result
}
async function createDraft({goal,design,dir,wiring}){
 const {Session}=await import('./core/src/agent/session.ts')
 const {createRegistry}=await import('./core/src/tools/index.ts')
 const before=new Set(await sessions()), session=Session.create(dir), registry=createRegistry()
 let sid,projectId,seq=0
 async function matches(){
  const p=await invoke(sid,identity)
  return p.ok&&p.value===projectId
 }
 async function call(stage,tool,input){
  if(sid&&!await matches())throw Error('活动工程已变化，停止操作')
  process.send({event:{stage,seq:++seq,projectId}})
  const r=await registry.call(tool,input,session.context())
  session.save()
  if(!r.ok)throw Error(tool+' '+r.error.message)
  return r.data
 }
 const p=await call('PROJECT','eda_project',{fresh:true})
 if(!p.isolated||p.reused||!p.projectId||!p.sessionId||before.has(p.sessionId))throw Error('新工程身份未确认')
 sid=p.sessionId;projectId=p.projectId
 try{
  const result=await schematic(goal,design,resolveProvider().provider,call,wiring)
  if(!await matches())throw Error('请检查当前工程')
  await new Promise(resolve=>setTimeout(resolve,8000))
  const {pageUuid:page,intent}=session.state.design.eda
  return {...result,projectId,page,sheet:intent?.sheet}
 }finally{
  if(!await matches())throw Error('工程身份改变，保留窗口')
  {
   const saved=await invoke(sid,'await eda.sch_Document.waitForAllDocsConsistent();return (await eda.sch_Document.save())!==false;')
   if(!saved.ok||saved.value!==true||!await matches())throw Error('未确认保存或身份改变，已保留窗口，请手动核查')
   const closed=await runCli(['session','close','--session',sid,'--destroy','true'],{retries:0})
   if(!closed.ok||closed.value?.status!=='closed'||(await sessions()).includes(sid))throw Error('新窗口关闭未确认，请检查')
  }
 }
}

async function draftBoard(msg){
 const {readSchematicNetlist,comparePinNets}=await import('./core/src/lceda/schematic-netlist.ts')
 const {verifySheet}=await import('./core/src/lceda/schematic-sheet.ts')
 const {page,nets,sheet,...result}=await createDraft(msg)
 const cli=locateCli().path
 const sid=await openFreshSession(cli)
 const matches=async()=>{const p=await invoke(sid,identity);return p.ok&&p.value===result.projectId}
 try{
  const r=await invoke(sid,'const u='+JSON.stringify(result.projectId)+';return await eda.dmt_Project.openProject(u)===true && await eda.dmt_Project.waitForReady(u,20000)===true;',{retries:0,timeoutMs:45000})
  if(!r.ok||!r.value||!await matches())throw Error('重开工程身份未确认')
  const observed=await readSchematicNetlist(sid,cli,page)
  if(!observed||comparePinNets(nets,observed).length||comparePinNets(observed,nets).length)throw Error('重新打开后连接不符，请检查原工程，未重复创建')
  await verifySheet({sessionId:sid,projectId:result.projectId,pageUuid:page,cliPath:cli},sheet)
  return {...result,reopened:true}
 }finally{
  if(!await matches())throw Error('重开窗口身份未确认，请手动核查')
  const c=await runCli(['session','close','--session',sid,'--destroy','true'],{retries:0})
  if(!c.ok||c.value?.status!=='closed'||(await sessions()).includes(sid))throw Error('无法确认重开窗口已关闭')
 }
}
const base='http://127.0.0.1:11434'
const env=process.env
function profiles(names){
 const clean=s=>typeof s==='string'&&/^[a-zA-Z0-9._:/-]{1,100}$/.test(s)
 const choices=names.filter(clean).map(model=>({profile:'local/'+model,label:model,local:true,model}))
 if(env.QWEN_TOKEN_PLAN_CN_API_KEY?.trim()||loadLocalRefs().QWEN_TOKEN_PLAN_CN_API_KEY){
   for(const model of ['qwen-flash','qwen-plus'])choices.push({profile:'qwen/'+model,label:'通义 · '+model,model})
 }
 if(env.DEEPSEEK_API_KEY?.trim()){
   const model=env.DEEPSEEK_MODEL||'deepseek-chat'
   if(clean(model))choices.push({profile:'deepseek/'+model,label:'DeepSeek · '+model,model})
 }
 if(env.WISH_OPENAI_KEY?.trim()&&clean(env.WISH_MODEL)){
   try{
     const u=new URL(env.WISH_OPENAI_BASE_URL)
     if(u.protocol==='https:'&&!u.username&&!u.password&&!u.search&&!u.hash)
       choices.push({profile:'custom/'+u.host+'/'+env.WISH_MODEL,label:u.host+' · '+env.WISH_MODEL,model:env.WISH_MODEL})
   }catch{}
 }
 return choices
}
async function select(profile){
 const choice=(await health()).profiles.find(p=>p.profile===profile)
 if(!choice)throw Error('模型不可用，请重新选择。不会自动切换供应商。')
 const provider=profile.split('/')[0]
 env.WISH_PROVIDER=choice.local||provider==='custom'?'compatible':provider
 env.WISH_TOOL_MODE='native'
 env.WISH_MODEL=choice.model
 if(choice.local)Object.assign(env,{WISH_OPENAI_BASE_URL:base+'/v1',WISH_OPENAI_KEY:'ollama'})
 if(provider!=='deepseek')delete env.DEEPSEEK_API_KEY
 if(provider!=='qwen')delete env.QWEN_TOKEN_PLAN_CN_API_KEY
 if(env.WISH_PROVIDER!=='compatible'){delete env.WISH_OPENAI_KEY;delete env.WISH_OPENAI_BASE_URL}
 return choice
}
delete process.env.WISH_AUTHORIZED_SOURCES
function get(path){try{return JSON.parse(readFileSync(path,'utf8'))}catch{return null}}
const identity='const p=await eda.dmt_Project.getCurrentProjectInfo();return p?.uuid || p?.projectUuid || "";'
async function sessions(){
 const s=await listSessions()
 if(!s.ok||!Array.isArray(s.value))throw Error('请先启动嘉立创 EDA 专业版并登录。')
 return s.value.filter(i=>i.status==='alive').map(i=>i.sessionId)
}
async function health(){
 const found=locateCli()
 let ollama=false,models=[],login=null,cli=found.path,problem=found.error||''
 try{
  const r=await fetch(base+'/api/tags',{redirect:'error',signal:AbortSignal.timeout(4500)})
  if(r.ok){models=(await r.json()).models.map(m=>m.name);ollama=true}
 }catch{}
 if(cli)try{
  for(const id of await sessions()){
   const check=await invoke(id,'const u=await eda.sys_Environment.getUserInfo();return Boolean(u&&Object.keys(u).length);',{timeoutMs:7000,retries:0})
   if(check.ok){login=check.value;if(login)break}
  }
 }catch(e){problem=e.message}
 return {cli,ollama,models,login,problem,profiles:profiles(models)}
}
function plan(goal){
 if(typeof goal!=='string'||!goal.trim()||goal.length>500)throw Error('请输入 1–500 个字符的 USB-C 设计需求。')
 const {load,aux,indicator,filterCap,preferences}=supported(goal)
 let remaining=null
 if(load){
  const outputs=[{port:'P1',mv:3300,ma:load}]
  if(aux)outputs.push({port:'P2',mv:5000,ma:aux})
  remaining=compilePower({version:1,connector:'usb-c',inputMv:5000,sourceMa:100,data:false,pd:false,outputs,indicator,filterCap}).remainingMa
 }
 return {t:aux?2:load?1:0,a:load??null,b:aux??0,indicator,filterCap,preferences,remaining}
}
async function openBoard(dir,expected){
 const state=get(join(dir,'.wish','session.json'))?.design
 const pid=state?.workflow?.project?.projectId??state?.eda?.projectId
 if(pid!==expected||!pid||!/^[-a-zA-Z0-9_]{8,100}$/.test(pid))throw Error('缺少有效的工程 ID')
 for(const id of await sessions()){
  const p=await invoke(id,identity)
  if(p.ok&&p.value===pid)return '该工程已在嘉立创 EDA 中打开'
 }
 const id=await openFreshSession(locateCli().path)
 const opened=await invoke(id,`const uuid=${JSON.stringify(pid)};return await eda.dmt_Project.openProject(uuid)===true && await eda.dmt_Project.waitForReady(uuid,20000)===true;`,{timeoutMs:40000,retries:0})
 if(!opened.ok||!opened.value||(await invoke(id,identity)).value!==pid)throw Error('重开工程身份未确认，请手动检查新窗口')
 return '已打开并核对 EDA 工程 ID'
}
async function build({dir,goal}){
 plan(goal)
 if(existsSync(dir))throw Error('请使用新的独立工程目录')
 const h=await health()

 if(!h.cli||h.problem||h.login===false)throw Error(h.problem||'请启动并登录嘉立创 EDA 专业版')
 const before=new Set(await sessions())
 const modelId=acceptanceModelId(resolveProvider())
 const snapshot=join(dir,'.wish','session.json'),input=join(dir,'requirements.json')
 let last=''
 function poll(){
  const f=get(snapshot)?.design?.workflow,m=get(input)
  const stage=f?.stage||(m?.spec?'PROJECT':'MODEL')
  const info={stage:stage==='DONE'?'VERIFY':stage,seq:f?.nextSeq||0,projectId:f?.project?.projectId,stats:m?.stats,ms:m?.ms}
  const s=JSON.stringify(info)
  if(last!==s){process.send({event:info});last=s}
 }
 poll()
 const interval=setInterval(poll,500)
 let r
 const {createRegistry}=await import('./core/src/tools/index.ts')
 const tools=createRegistry()
 // Use the document writer from the core's schematic workflow so wires survive reopening.
 const registry={call:(name,input,ctx)=>tools.call(name,name==='eda_wiring'?{...input,documentWire:true,powerSymbols:false}:input,ctx)}
 try{r=await runTypecReference({dir,modelId:AUTO_ID,provider:null,goal,maxSteps:24,registry})}
 finally{clearInterval(interval);poll()}
 if(!r.ok)throw Error(r.summary+' '+(r.failedAt||''))
 const verified=await verifyReferenceRound({dir,modelId:AUTO_ID})
 if(!verified.ok)throw Error(verified.error.message)
 const ev=verified.value,m=get(input)
 verifyProfile(m,modelId,'native',goal)
 replayInput(dir,ev.taskId)
 const project=get(snapshot).design.workflow.project
 if(before.has(project.sessionId)||project.projectId!==ev.projectId)throw Error('新工程会话身份不符')
 const current=await invoke(project.sessionId,identity)
 if(!current.ok||current.value!==ev.projectId)throw Error('请检查 EDA，当前工程身份未确认')
 const name=await invoke(project.sessionId,'const p=await eda.dmt_Project.getCurrentProjectInfo();return String(p?.name||p?.title||"");')
 process.send({event:{stage:'REOPEN',projectId:ev.projectId}})
 const state=get(snapshot)?.design?.eda
 if(!state?.pageUuid||state.projectId!==ev.projectId||state.sessionId!==project.sessionId)throw Error('图页或工程身份未确认')
 const reopened=await confirmSaved(project,state.pageUuid,ev.nets)
 const result={reopened,projectId:ev.projectId,projectName:name.ok?name.value:'',components:ev.placements.length,nets:ev.nets.length,files:ev.files.map(f=>({kind:f.kind,sha256:f.sha256})),stats:m.stats,ms:m.ms,stage:'DONE'}
 try{result.review=await powerReview(dir)}catch(e){result.reviewError=e.message}
 return result
}
async function confirmSaved(project,pageUuid,expected){
 const {readSchematicNetlist,comparePinNets}=await import('./core/src/lceda/schematic-netlist.ts')
 const {sessionId:sid,projectId:pid}=project
 const owns=async id=>(await invoke(id,identity)).value===pid
 const active=await listSessions()
 if(!active.ok||!active.value.some(s=>s.status==='alive'&&s.origin==='cli'&&s.sessionId===sid)||!await owns(sid))throw Error('会话已变化，保留窗口')
 const saved=await invoke(sid,`
   const page=${JSON.stringify(pageUuid)}
   await eda.dmt_EditorControl.openDocument(page)
   if(!await eda.dmt_EditorControl.waitForDocumentReady(page,20000))return false
   await eda.sch_Document.waitForAllDocsConsistent()
   return (await eda.sch_Document.save())!==false
 `,{timeoutMs:45000,retries:0})
 if(!saved.ok||saved.value!==true||!await owns(sid))throw Error('原理图保存未确认，已保留窗口')
 const closed=await runCli(['session','close','--session',sid,'--destroy','true'],{retries:0})
 if(!closed.ok||closed.value?.status!=='closed'||(await sessions()).includes(sid))throw Error('未确认任务窗口关闭，无法核对重开')
 const cli=locateCli().path
 const id=await openFreshSession(cli)
 const opened=await invoke(id,'const u='+JSON.stringify(pid)+';return await eda.dmt_Project.openProject(u)===true && await eda.dmt_Project.waitForReady(u,20000)===true;',{retries:0,timeoutMs:45000})
 if(!opened.ok||!opened.value||!await owns(id))throw Error('重开项目身份未确认，请检查窗口')
 const actual=await readSchematicNetlist(id,cli,pageUuid)
 if(!await owns(id)||!actual?.length||actual.length!==expected.length||comparePinNets(expected,actual).length||comparePinNets(actual,expected).length)throw Error('重开后网表与预期不符，禁止使用制造文件。已保留窗口供检查。')
 return {nets:actual.length,pins:actual.reduce((n,v)=>n+v.pins.length,0)}
}
async function reviewReceipt(dir){
 const meta=get(join(dir,'generated.json'))?.research
 const rules=meta?.rules
 if(!['sht-standard-v1','can-middle-v1','cross-v1'].includes(rules))throw Error('不支持此版本，请选择包含 generated.json 的研究目录')
 try{
  const {verifyRun}=await import('./core/src/agents/research/verify.ts')
  const {auditCanProject,auditLogicProject}=await import('./core/src/agents/research/can-audit.ts')
  const result=rules==='sht-standard-v1'?verifyRun(dir):rules==='can-middle-v1'?auditCanProject(dir):auditLogicProject(dir,meta.device)
  if(result.status.toLowerCase()!=='verified'||result.closed!==2)throw Error()
  return {rules,parts:result.parts,nets:result.nets,closed:result.closed,device:rules==='cross-v1'?String(meta.device.mpn).slice(0,60):rules==='can-middle-v1'?'SN65HVD230DR':'SHT40-AD1B-R3'}
 }catch{throw Error('回执缺失或不一致，无法确认原理图。请选择原始完整目录。')}
}
process.once('message',async msg=>{
 try{
  let result
  switch(msg.op){
   case 'research':result=await reviewReceipt(msg.dir);break
   case 'health':result=await health();break
   case 'plan':{
    
    const {profile,label,local}=await select(msg.profile)
    const corrections=[]
    const spec=msg.autonomous&&msg.goal===f103Goal?{t:3,corrections,...await generateCircuit(msg.goal,f103Knowledge,resolveProvider().provider,e=>corrections.push({attempt:e.attempt,ms:e.ms,issue:e.issue}))}:msg.autonomous?{t:3,design:await planDesign(msg.goal,resolveProvider().provider)}:plan(msg.goal)
    result={...spec,profile,modelLabel:label,local:!!local};break
   }
   case 'build':await select(msg.profile);result=msg.design?await draftBoard(msg):await build(msg);break
   case 'open':result=await openBoard(msg.dir,msg.projectId);break
   default:throw Error('未知操作')
  }
  process.send({ok:true,result})
 }catch(e){process.send({ok:false,error:String(e.message||e).slice(0,1200)})}
 finally{process.disconnect()}
})

