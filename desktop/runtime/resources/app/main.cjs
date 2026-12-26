
const {app,BrowserWindow,ipcMain,shell,dialog}=require('electron')
const fs=require('node:fs'),path=require('node:path'),{fork}=require('node:child_process'),{randomUUID,createHash}=require('node:crypto')
const {pathToFileURL}=require('node:url')
const index=path.join(__dirname,'index.html')
const root=(fs.existsSync('E:/LCEDA-Projects/Desktop')||process.execPath.toLowerCase().startsWith('e:'))?'E:\\LCEDA-Projects\\Desktop':path.join(app.getPath('documents'),'LCEDA Agent','Projects')
let activeId=null,win,busy=false,proposal=null,checking=null
app.setName('LCEDA Agent Desktop')
app.setPath('userData',path.join(app.getPath('appData'),'LCEDA-Agent-Desktop'))
const ids=/^board-[0-9a-f-]{36}$/
function folder(id){
 if(typeof id!=='string'||!ids.test(id))throw Error('工程编号无效')
 return path.join(root,id)
}
function indexFile(id){return folder(id)+'.json'}
function checks(dir){
 try {
  const t=path.join(dir,'transcripts')
  const files=fs.readdirSync(t).filter(n=>n.endsWith('.jsonl'))
  if(files.length!==1)return null
  const events=fs.readFileSync(path.join(t,files[0]),'utf8').trim().split(/\r?\n/).map(l=>JSON.parse(l))
  const good=events.filter(e=>e.ev==='step'&&e.ok).reverse()
  const sch=good.find(e=>e.tool==='eda_review'&&e.result?.scope==='sch')?.result.schematic
  const pcb=good.find(e=>e.tool==='eda_review'&&e.result?.scope==='pcb')?.result.pcb
  const route=good.find(e=>e.tool==='eda_pcb_route')?.result
  return {erc:sch?.erc?.errors,drc:pcb?.drc?.source==='official'?pcb.drc.errors:null,rat:route?.ratlinesAfter}
 }catch{return null}
}
function snapshot(v){if(v.design)return {}
  try{
   const dir=folder(v.id)
   const w=JSON.parse(fs.readFileSync(path.join(dir,'.wish','session.json'),'utf8')).design?.workflow
   if(w?.project?.projectId&&v.projectId&&v.projectId!==w.project.projectId)return {}
   return {checks:v.status==='ok'?checks(dir):null,placed:Object.values(w?.placed||{}).map(p=>({ref:p.designator,name:p.deviceName,code:p.lcsc})),network:(w?.nets||[]).map(n=>n.name),proof:Object.keys(w?.evidence||{})}
  }catch{return {}}
}
function list(){
 return fs.readdirSync(root).filter(n=>n.endsWith('.json')&&ids.test(n.slice(0,-5))).flatMap(n=>{
  try{const v=JSON.parse(fs.readFileSync(path.join(root,n),'utf8'))
   if(v.id+'.json'!==n)return []
   if(v.status==='run'&&activeId!==v.id)v.status='interrupted'
   return [{...v,...snapshot(v)}]
  }catch{return []}
 }).sort((a,b)=>b.created-a.created)
}
function save(record){
 const dst=indexFile(record.id)
 fs.writeFileSync(dst+'.tmp',JSON.stringify(record,null,2),'utf8')
 fs.renameSync(dst+'.tmp',dst)
}
function redacted(value,key=''){
  if(value===null||typeof value==='number'||typeof value==='boolean')return value
  if(typeof value==='string'){
    if(/api.?key|secret|password|cookie|authorization|credential|account|project.?id|^path$|^dir$|^prompt$|raw|response/i.test(key))return '[REDACTED]'
    return value.replace(/(?:sk-|Bearer\s+|api[_-]?key\s*[=:]\s*)[^\s"']+|[A-Za-z]:\\[^\n"']+|https?:\/\/[^\s"']+/gi,'[REDACTED]')
  }
  if(Array.isArray(value))return value.slice(0,50).map(v=>redacted(v,key))
  if(typeof value==='object')return Object.fromEntries(Object.entries(value).slice(0,80).map(([k,v])=>[k,redacted(v,k)]))
  return undefined
}
function diagnosticsBundle(){
  const records=list().slice(0,30).map(v=>({idHash:createHash('sha256').update(v.id).digest('hex').slice(0,12),status:v.status,stage:v.stage,modelLabel:v.modelLabel,created:v.created,finished:v.finished,error:v.error,stats:v.stats,checks:v.checks,components:v.components,nets:v.nets}))
  return {schema:'lceda-agent/diagnostics/v1',created:new Date().toISOString(),client:'LCEDA Agent Desktop',version:'0.5.0-beta.2',privacy:'local-export-only',records:redacted(records)}
}
async function exportDiagnostics(){
  const choice=await dialog.showSaveDialog(win,{title:'导出脱敏诊断包',defaultPath:'lceda-agent-diagnostics.json',filters:[{name:'脱敏诊断包',extensions:['json']} ]})
  if(choice.canceled||!choice.filePath)return null
  fs.writeFileSync(choice.filePath,JSON.stringify(diagnosticsBundle(),null,2),'utf8')
  return choice.filePath
}
async function recordFeedback(input){
  const message=typeof input?.message==='string'?input.message.trim().slice(0,2000):''
  if(!message)throw Error('请填写反馈内容')
  const dir=path.join(app.getPath('userData'),'feedback');fs.mkdirSync(dir,{recursive:true})
  const file=path.join(dir,`${Date.now()}-${randomUUID()}.json`)
  fs.writeFileSync(file,JSON.stringify({schema:'lceda-agent/feedback/v1',created:new Date().toISOString(),category:String(input.category||'other').slice(0,32),message:redacted(message,'message'),diagnostics:diagnosticsBundle()},null,2),'utf8')
  return file
}
function worker(msg,event=()=>{}){
 return new Promise((res,rej)=>{
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>! /^(WISH_|DEEPSEEK_|OPENAI_|QWEN_|DASHSCOPE_|NODE_|ELECTRON_|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)/i.test(k)))
  if(['health','plan','build'].includes(msg.op)){
    for(const k of ['DEEPSEEK_API_KEY','DEEPSEEK_MODEL','QWEN_TOKEN_PLAN_CN_API_KEY','WISH_OPENAI_KEY','WISH_OPENAI_BASE_URL','WISH_MODEL']){
      if(process.env[k])env[k]=process.env[k]
    }
  }
  const c=fork(path.join(__dirname,'worker.mjs'),[],{cwd:path.join(__dirname,'core'),execPath:path.join(__dirname,'node.exe'),execArgv:[],env,windowsHide:true,stdio:['ignore','ignore','pipe','ipc']})
  let err=''
  c.stderr.on('data',chunk=>{err=(err+chunk).slice(-1200)})
  c.on('message',o=>{if(o.event)event(o.event);else if(o.ok)res(o.result);else rej(Error(o.error))})
  c.once('error',rej)
  c.send(msg)
  c.once('exit',code=>rej(Error('Agent 进程退出 '+code+' '+err)))
 })
}
function update(v,fields){
 Object.assign(v,fields)
 try{save(v)}catch{v.saveError=true}
 if(win&&!win.isDestroyed())win.webContents.send('update',{...v,...snapshot(v)})
}
function handle(name,fn){
 ipcMain.handle(name,async(e,arg)=>{
  if(e.sender!==win.webContents||e.senderFrame!==win.webContents.mainFrame||e.senderFrame.url!==pathToFileURL(index).href)throw Error('页面来源不符')
  try{return {ok:true,data:await fn(arg)}}catch(err){return {ok:false,error:err.message}}
 })
}
function setup(){
 fs.mkdirSync(root,{recursive:true})
 handle('list',()=>({root,projects:list()}))
 handle('health',()=>checking??=worker({op:'health'}).finally(()=>{checking=null}))
 handle('research',async ()=>{
  if(busy)throw Error('请等待当前工程结束')
  const choice=await dialog.showOpenDialog(win,{title:'选择含 generated.json 的研究回执目录',properties:['openDirectory']})
  if(choice.canceled)return null
  return worker({op:'research',dir:choice.filePaths[0]})
 })
 handle('plan',async ({goal,profile,autonomous})=>{
  if(busy)throw Error('已有任务正在运行，请等待其结束。')
  proposal=null
  const result=await worker({op:'plan',goal,profile,autonomous})
  proposal={...result,goal,token:randomUUID()}
  return proposal
 })
 handle('start',({token,name,goal,profile})=>{
  if(busy||!proposal||proposal.design?.questions.length||proposal.token!==token||goal!==proposal.goal||profile!==proposal.profile)throw Error('请重新核对需求，避免重复建板。')
  if(typeof name!=='string'||!name.trim()||name.length>48)throw Error('请填写工程别名。')
  const {token:unused,...plan}=proposal
  const id='board-'+randomUUID(),dir=folder(id),v={...plan,id,name:name.trim(),dir,created:Date.now(),status:'run',stage:'PREP'}
  save(v);busy=true;activeId=id;proposal=null
  worker({op:'build',wiring:v.wiring,design:v.design,dir,goal:v.goal,profile:v.profile},data=>update(v,data)).then(data=>update(v,{...data,status:v.design?'draft':'ok',finished:Date.now()}),e=>update(v,{error:e.message,status:'failed',finished:Date.now()})).finally(()=>{busy=false;activeId=null})
  return v
 })
 handle('fab',async id=>{
   const v=list().find(i=>i.id===id)
   if(v?.status!=='ok')throw Error('尚未通过制造包复核')
   const pathFab=path.join(folder(id),'build','fab')
   if(!fs.statSync(pathFab,{throwIfNoEntry:false})?.isDirectory())throw Error('制造文件目录不存在')
   const error=await shell.openPath(pathFab)
   if(error)throw Error(error)
 })
 handle('folder',async id=>{
  const p=id?folder(id):root
  if(!fs.statSync(p,{throwIfNoEntry:false})?.isDirectory())throw Error('尚未创建本地工程目录。')
  const error=await shell.openPath(p)
  if(error)throw Error(error)
 })
  handle('exportDiagnostics',exportDiagnostics)
  handle('feedback',recordFeedback)
 handle('open',async id=>{
  if(busy)throw Error('请等待当前任务完成。')
  const projectId=list().find(v=>v.id===id)?.projectId
  if(!projectId)throw Error('缺少已创建的工程记录。')
  busy=true
  try{return await worker({op:'open',dir:folder(id),projectId})}finally{busy=false}
 })
}
if(!app.requestSingleInstanceLock()){app.quit()}else{
 app.on('second-instance',()=>{if(win&&!win.isDestroyed()){if(win.isMinimized())win.restore();win.show();win.focus()}})
 app.whenReady().then(()=>{
  setup()
  win=new BrowserWindow({width:1440,height:960,minWidth:930,minHeight:640,show:false,autoHideMenuBar:true,backgroundColor:'#FFFFFF',title:'LCEDA Agent Desktop',icon:path.join(__dirname,'icon.png'),webPreferences:{preload:path.join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false,devTools:false}})
  win.setMenu(null)
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
  win.webContents.on('will-navigate',e=>e.preventDefault())
  win.webContents.session.setPermissionRequestHandler((w,p,cb)=>cb(false))
  win.once('ready-to-show',()=>win.show())
  win.on('close',e=>{if(busy){e.preventDefault();dialog.showMessageBox(win,{message:'嘉立创 EDA 任务正在执行，请等待结束后关闭客户端。'})}})
  win.loadFile(index)
 }).catch(e=>{dialog.showErrorBox('LCEDA Agent',e.message);app.quit()})
 app.on('window-all-closed',()=>app.quit())
}


