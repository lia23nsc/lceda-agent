
const api=window.desktop
let profile=localStorage.getItem('activeModel')||'local/qwen2.5:7b'
const currentModel=()=>health?.profiles?.find(p=>p.profile===profile)
function choices(){
 const items=health?.profiles||[]
 return '<div class="modelList">'+items.map((p,i)=>btn('pick:'+i,
   ic(p.local?'cpu':'cloud',20)+'<span>'+h(p.label)+'<small>'+(p.local?'本机 Ollama':'云端 API · 发送设计需求')+'</small></span>'+(p.profile===profile?ic('check',19):''),
   'modelOption'+(p.profile===profile?' chosen':''))).join('')+
   (items.length?'':'<p>未检测到模型。请启动 Ollama 或配置云端凭据。</p>')+'</div>'
}
async function pickModel(){
 if(waiting)return
 if(!health)await refresh()
 dialog('切换模型',choices()+'<p class="sub">Ctrl + M 快捷打开。只影响下一次设计，不会更换运行中的模型。</p>',btn('env','模型与环境','btn'))
}
const tags={draft:'原理图待复核',run:'运行中',ok:'已完成',failed:'未通过',interrupted:'中断'}
const stateTag=v=>tag(v.status)
const stamp=t=>new Date(t).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false})
let prefs={reduce:localStorage.getItem('reduce')==='true'},projects=[],page='home',selected,modalAction,toastTimer,health,root='',query='',filter='all',previous='home',waiting=false
function sample(t,a=50,b=30){
 return '设计一块 USB-C 5V 取电板，'+(t===0?'增加一个电源指示灯，':`3.3V 稳压输出，负载 ${a}mA，`)+(t===2?`另加5V输出负载${b}mA，`:'')+'2P 排针输出，无需数据和 PD。'
}
const f103Goal="设计 STM32F103C8T6 最小系统，外部稳定 3.3V 单电源，内部 HSI，从用户 Flash 启动，使用 10k 下拉和 100nF 复位电容。供电双针按正负顺序，复位双针按信号、地顺序，四针 SWD 顺序为目标电压参考、地、数据、时钟。保留必要的数字和模拟去耦，其他 GPIO 不引出，不增加其他模块。"
let autonomous=true,draft={goal:''}
const running=()=>projects.find(v=>v.status==='run')
const connection=()=>!health?'正在检测':currentModel()&&health.cli&&health.login?'环境就绪':'检查环境'
function showError(e){
 const message=String(e.message||e)
 dialog('请检查',`<div class="stack"><p class="hint error">${h(message)}</p><p class="sub">请核对需求和模型输出。自主原理图仅用于低压实验，必须人工复核。</p></div>`,btn('close','知道了','primary'))
}
function go(p){
 close();document.body.classList.remove('mobileNav')
 if(p==='projects'){filter='all';query=''}
 page=p;draw()
}
function openRecord(v){
 if(!v)return
 if(page!=='detail')previous=page
 selected=v;go('detail')
}
async function refresh(){
 health=await api.health()
 nav()
 if(page==='home'){const b=document.querySelector('.modelPick');if(b)b.innerHTML=ic(currentModel()?.local?'cpu':'cloud',17)+h(currentModel()?.label||'选择模型')+ic('chevron-down',14)}
 if(['setting','model'].includes(page))draw(true)
}
function modelPage(){
 return headline('模型与环境','点击即可切换。当前任务使用确认创建时的模型，不自动回退。',btn('refresh',ic('rotate-ccw')+'重新检测','btn'))+`<div class="panel pad stack">
 ${choices()}<p class="sub">本地模型由 Ollama 提供。云端选项按本机配置显示，实际可用性以请求结果为准。列表更新后点击重新检测。</p>
 <div class="configItem"><h3>嘉立创 EDA 专业版 · ${health?.login?'检测到登录':health?.login===false?'请登录':'未确认登录'}</h3><p class="sub">${h(health?.cli||'未找到客户端')} ${h(health?.problem||'')}</p></div>
 <div class="hint">选择工作台模板后，规则引擎先检查需求。模型提取通过后，EDA 将在新窗口创建真实项目。请勿在执行中切换新窗口内的工程。</div></div>`
}
function settings(){return headline('偏好设置','LCEDA Agent Desktop · 桌面版 0.5.0 · 核心 c8b3da9')+`<div class="panel pad"><div class="configItem between"><div><h3>本地工程回执</h3><p>${h(root)}</p></div>${btn('folder','打开目录','btn')}</div><div class="configItem between"><h3>减少动态效果</h3><button role="switch" aria-label="减少动态效果" aria-checked="${prefs.reduce}" data-a="reduce" class="switch"></button></div><div class="configItem between"><div><h3>受控 Beta 反馈</h3><p class="sub">反馈只写入本机。诊断包会移除凭据、路径、需求原文和工程内容。</p></div><div class="row">${btn('diagnostics',ic('download')+'导出脱敏诊断包','btn')}${btn('feedback',ic('clipboard-list')+'提交本地反馈','btn')}</div></div><p class="hint">本机保留需求、任务记录和制造资料。在线 EDA 工程由你登录的嘉立创账号管理。分享前请先打开诊断包确认内容。</p></div>`}
const phases=[['PREP','检查本地环境'],['MODEL','模型解析需求'],['PROJECT','创建 EDA 工程'],['SEARCH','搜索官方器件'],['FOOTPRINT','核对封装'],['PLACE','放置元件'],['WIRE','连接网络'],['SCH_REVIEW','检查原理图'],['SYNC','同步 PCB'],['OUTLINE','设置板框'],['LAYOUT','元件布局'],['ROUTE','自动布线'],['PCB_REVIEW','PCB 检查'],['FAB','导出制造文件'],['VERIFY','复核回执'],['DONE','验收通过']]
function facts(v){
 if(v.wiring)return '<div class="hint"><b>STM32 单电源实验原理图 · DS5319 Rev 20</b><p>模型提交 '+v.corrections.length+' 次，待核对官方器件引脚。未验证 PCB 和上电。</p>'+v.corrections.filter(c=>c.issue).map(c=>'<p>已纠正 '+h(c.issue)+'</p>').join('')+v.design.parts.map(a=>h(a.ref+' · '+a.purpose+' · '+a.query)).join('<br>')+'<hr>'+v.wiring.nets.map(n=>h(n.name+'　'+n.pins.join(' '))).join('<br>')+'</div>'
 if(v.design)return (v.reopened?'<p class="hint">已重开核对全部声明网络，仍需人工审查电路。</p>':'')+'<div class="hint"><b>实验原理图 · 不生成 PCB 或制造包</b><br>'+v.design.modules.map(h).join('<br>')+'<hr>'+v.design.parts.map(a=>h(a.ref+' · '+a.query+' · '+a.purpose)).join('<br>')+'<hr>请核对器件、供电和连接。模型可能漏件或误选，ERC 无法保证功能正确。</div>'
 return `<div class="hint"><strong>${templates[v.t].title} · 5 V 输入 · 2P 排针</strong>${v.a?'P1 3.3 V / '+v.a+' mA'+(v.b?'　P2 5 V / '+v.b+' mA':'')+'　参考电流余量 '+v.remaining+' mA':'5 V 直出，负载未指定'}${v.indicator?'　含指示灯':''}${v.filterCap?'　含滤波电容':''}<br>不传输数据，不使用 PD。</div>`
}
function placedView(v){
  if(!v.placed?.length)return ''
  return `<div class="panel pad stack"><div class="between"><h2>实际放置</h2><span class="sub">${v.placed.length} 件</span></div>${v.placed.map(p=>`<div class="between"><b style="width:44px">${h(p.ref)}</b><span class="flex ellipsis">${h(p.name)}</span><small>${h(p.code)}</small></div>`).join('')}${v.network?.length?`<p class="hint">网络　${v.network.map(h).join(' · ')}</p>`:''}</div>`
}
function results(v){
 const r=v.review
 return `<div class="panel pad stack"><div class="between"><h2>验收与制造资料</h2>${btn('fab:'+v.id,'打开制造目录','btn')}</div>${v.reopened?.nets?'<p class="hint">已重开核对 · '+v.reopened.nets+' 条网络 · '+v.reopened.pins+' 个接线引脚</p>':'<p class="sub">历史记录缺少重开网表核对。</p>'}${v.files?`<p>${v.components} 个器件　${v.nets} 个网络　${v.files.length} 份制造回执</p>${v.checks?`<p class="hint">原理图 ERC 错误　${h(v.checks.erc??'未知')}　　 官方 DRC 错误　${h(v.checks.drc??'未知')}　　 未布线　${h(v.checks.rat??'未知')}</p>`:''}${v.files.map(f=>`<div class="row">${ic('file-text')} ${h(({bom:'BOM 物料清单',gerber:'Gerber 制造包',pickplace:'贴片坐标'})[f.kind]||f.kind)} <small class="ellipsis">SHA-256　${h(f.sha256)}</small></div>`).join('')}`:'尚未完成验证。'}
 ${r?`<h3>专项审板</h3>${r.padExits?`<div>焊盘出线 ${r.padExits.checked} 处，修正 ${h(r.padExits.corrected??"—")} 条，剩余斜出 ${r.padExits.diagonal}，未知 ${r.padExits.unknown}</div>`:'<p class="sub">该任务未返回焊盘出线专项统计。</p>'}${r.checks.map(c=>`<div class="between wrap"><span>${h(c.check)}</span><span class="sub">${h(c.measured??'—')} · ${h(c.status)}　${h(c.reason??'')}</span></div>`).join('')}`:h(v.reviewError||'')}
 <p class="sub">unknown 表示证据不足。请单独复核器件、机械方向、DFM 和电气安全，未做实物上电验证。</p></div>`
}
function reviewPage(){return headline('工程审板','选择已完成的真实工程查看专项审板记录。')+rows(projects.filter(v=>v.status==='ok'))}
function details(){
 const v=selected,idx=phases.findIndex(([s])=>v.stage===s)
 const groups=[[0,1],[2],[3,4],[5,6,7],[8,9,10,11,12],[13,14,15]];if(v.design)groups.length=4
 return `<div class="between wrap pageTop"><div><h1>${h(v.name)}</h1><p>${stamp(v.created)} · ${h(v.modelLabel||'qwen2.5:7b')}${v.finished?' · 总用时 '+Math.round((v.finished-v.created)/1000)+' 秒':''}</p></div><div class="row">${btn('folder:'+v.id,ic('folder-open')+'本地目录','btn')}${v.projectId&&v.status!=='run'?btn('board:'+v.id,'在 EDA 中打开','primary'):''}</div></div>
 <div class="work"><div class="stack workLeft"><div class="panel pad stack"><div class="between"><h2>设计需求</h2>${stateTag(v)}</div><p class="goal">${h(v.goal)}</p>${facts(v)}
 ${v.saveError?'<p class="hint error">任务状态未能写入磁盘。</p>':''}
 ${v.error?`<div class="hint error">${h(v.error)}${v.projectId?'　已有 EDA 工程，请先检查，不要重复创建。':''}</div>`:''}
 ${v.projectId?`<div><strong>${h(v.projectName?.split("/").at(-1)||'已创建嘉立创工程')}</strong><p class="sub" style="overflow-wrap:anywhere">ID　${h(v.projectId)}</p></div>`:''}
 ${v.stats?`<p class="sub">模型请求 ${h(v.stats.http)} 次　输入 ${h(v.stats.promptTokens)} / 输出 ${h(v.stats.completionTokens)} tokens　用时 ${(v.ms/1000).toFixed(1)} 秒</p>`:''}
 ${v.status==='run'?'<p class="sub">请保留新建的 EDA 窗口，等待真实回执。模型首次加载可能需要数分钟。</p>':btn('reuse','载入需求到工作台','btn')}</div>
 ${placedView(v)}${v.files?results(v):v.design||v.placed?.length?'':`<div class="panel viewport"><div class="picture big t${v.t}" style="height:240px"><img src="${art[v.t]}"></div><div class="legend">模板示意图 · 实际设计以嘉立创窗口为准</div></div>`}</div>
 <div class="panel pad"><h2>真实执行进度</h2><p class="sub">${h(v.stage)} · 序号 ${v.seq||0}</p><div class="phases">${groups.map((g,i)=>{
 const done=idx>g.at(-1)||v.status==='ok'||v.status==='draft',now=g.includes(idx)&&!done
 return `<div class="phase ${done?'done':now?'live':''}"><span>${done?ic('check',15):now&&v.status==='run'?ic('circle-dashed'):i+1}</span><div><b>${['本地需求提取','新建独立工程','器件与封装','原理图与连线','PCB 布局布线','导出与核验'][i]}</b><p class="sub">${done?'已完成':now?(phases[idx]?.[1]+' · '+tags[v.status]):'等待上一步'}</p></div></div>`
 }).join('')}</div></div></div>`
}
async function start(consent=false){
 if(waiting)return
 if(running())return openRecord(running())
 waiting=true
 try{
  const goal=draft.goal.trim()
  if(!currentModel()){waiting=false;return pickModel()}
  if(!goal)return $('prompt').focus()
  if(autonomous&&!currentModel().local&&!consent)return dialog('使用云端模型','将发送需求，确认建图后还会发送候选器件和引脚信息，可能产生费用。',footer('继续规划'),()=>{close();return start(true)})
  const mode=autonomous
  const button=document.querySelector('[data-a="start"]')
  button.disabled=true
  button.textContent='规划中…'
  let p
  try{p=await api.plan({goal,profile,autonomous})}finally{button.disabled=false;button.textContent=mode?'规划方案':'开始设计'}
  if(mode!==autonomous||page!=='home'||draft.goal.trim()!==goal||profile!==p.profile)return
  if(p.design?.questions.length)return dialog('补充设计需求','<p>'+p.design.questions.map((q,i)=>h((i+1)+'．'+q)).join('<br>')+'</p><textarea id="answer" class="textField" placeholder="按序号逐行回答"></textarea>',footer('更新方案'),()=>{
    const a=$('answer').value.trim()
    if(!a)return $('answer').focus()
    const prompts=p.design.questions.map((q,i)=>'待答问题'+(i+1)+'：'+q).join('\n')
    const next=goal+'\n'+prompts+'\n补充：'+a
    if(next.length>3000)return toast('需求与问答超过 3000 字，请精简需求后重试')
    draft.goal=next
    close();go('home');return start(consent)
  })
  if(page!=='home'||draft.goal.trim()!==goal)return
  dialog(p.design?'核对方案并创建实验原理图':'创建真实 EDA 工程',`<div class="stack"><label>本机任务名<input class="textField" id="taskName" maxlength="48" value="${h(p.design?.title||names[p.t])}"></label><p class="goal">${h(goal)}</p>${facts(p)}<p class="sub">${p.local?'使用本机模型':'设计需求将发送至云端，可能产生 API 费用。模型'} ${h(p.modelLabel)}，在当前嘉立创账号创建新的独立工程。EDA 工程名由核心自动分配，可能同步至云端。不会下单。${p.design?'':'验收时仅关闭并重开本次创建的 EDA 窗口。'}</p></div>`,footer('确认创建'),async()=>{
    const name=$('taskName').value.trim()
    if(!name)return $('taskName').focus()
    modalAction=null
    if(mode!==autonomous||draft.goal.trim()!==goal||profile!==p.profile){close();throw Error('需求或模型已改变，请重新规划')}
    const v=await api.start({token:p.token,name,goal,profile})
    projects=[v,...projects.filter(item=>item.id!==v.id)];openRecord(v)
  })
 }finally{waiting=false}
}
function parameters(){
 const t=/另加/.test(draft.goal)?2:/3\.3/.test(draft.goal)?1:0
 const loads=Array.from(draft.goal.matchAll(/负载(?:电流)?\s*(\d+)\s*mA/gi),m=>Number(m[1]))
 dialog('模板参数',`<div class="stack"><label>参考方案<select id="recipe">${templates.map((p,k)=>`<option value="${k}" ${k===t?'selected':''}>${p.title}</option>`).join('')}</select></label><label id="l1">3.3 V 负载（mA）<input class="textField" id="amp" value="${loads[0]??50}" type="number"></label><label id="l2">另加 5 V 负载（mA）<input class="textField" id="amp2" value="${loads[1]??30}" type="number"></label><p class="hint" id="budget"></p><p class="sub">应用模板会重新填写输入框，正式提交前将由核心复核。</p></div>`,footer('填入需求'),()=>{draft.goal=sample(+$('recipe').value,+$('amp').value,+$('amp2').value);go('home')})
 function sync(){
  const t=+$('recipe').value,a=+$('amp').value,b=+$('amp2').value,sum=a+(t===2?b:0)
  $('l1').hidden=t===0;$('l2').hidden=t!==2
  let valid=!t||Number.isInteger(a)&&a>0&&(t!==2||Number.isInteger(b)&&b>0)&&sum<=100
  $('budget').textContent=t===0?'5 V 直出，带电源指示灯，不指定负载。':valid?'100 mA 参考预算，剩余 '+(100-sum)+' mA':'每路须为正整数，总负载不得超过 100 mA'
  $('sheet').querySelector('[data-a="confirm"]').disabled=!valid
 }
 for(const k of ['recipe','amp','amp2'])$(k).oninput=sync
 sync()
}
async function action(a){
 const [act,arg]=a.split(':')
 switch(act){
 case 'collapse':document.body.classList.toggle('slim');nav();break
 case 'go':go(arg);break
 case 'research':return dialog('研究回执复核','<div class="stack"><p>选择含 generated.json 和 eda 文件夹的本机研究目录。支持 SHT40、CAN 中间节点和双输入与门。</p><p class="sub">只读核对保存、重开和网表记录。不调用模型、不打开 EDA，不重新验证选型和 PCB。</p></div>',footer('选择本地目录'),async()=>{
   const result=await api.research()
   if(!result)return
   dialog('原理图回执一致','<div class="stack"><h3>'+h(result.device)+'</h3><p>'+result.parts+' 个器件 · '+result.nets+' 条网络 · '+result.closed+' 次关窗</p><p class="sub">已核对保存与重开记录 · '+h(result.rules)+'<br>仅说明回执一致，未复验原厂资料、PCB 或实物。</p></div>',btn('close','完成','primary'))
  })
  case 'f103':autonomous=true;draft.goal=f103Goal;go('home');break
 case 'quick':autonomous=false;draft.goal=sample(0);go('home');break
 case 'auto':case 'new':autonomous=true;draft.goal='';go('home');$('prompt').focus();break
 case 'template':autonomous=false;draft.goal=sample(+arg);go('home');$('prompt').focus();break
 case 'start':await start();break
 case 'params':parameters();break
 case 'confirm':await modalAction?.();break
 case 'close':close();break
 case 'choose':await pickModel();break
 case 'pick':{
   const item=health?.profiles[Number(arg)]
   if(!item||waiting)return
   profile=item.profile
   localStorage.setItem('activeModel',profile)
   close();draw(true);toast('已选择 '+item.label);break
 }
 case 'env':go('model');await refresh();break
 case 'refresh':await refresh();toast('检测完成');break
 case 'diagnostics':{const p=await api.exportDiagnostics();if(p)toast('已导出脱敏诊断包');break}
 case 'feedback':dialog('提交本地反馈','<div class="stack"><label>类别<select id="feedbackCategory"><option value="bug">功能问题</option><option value="quality">设计质量</option><option value="model">模型兼容</option><option value="other">其他</option></select></label><label>内容<textarea id="feedbackMessage" class="textField" maxlength="2000" rows="6" placeholder="请描述现象、复现步骤和期望结果，不要填写 API Key、账号或工程文件内容"></textarea></label><p class="sub">提交后仅保存在本机，不会自动上传。</p></div>',footer('保存反馈'),async()=>{const message=$('feedbackMessage').value.trim();if(!message)return $('feedbackMessage').focus();await api.feedback({category:$('feedbackCategory').value,message});close();toast('反馈已保存在本机')}}break
 case 'reduce':prefs.reduce=!prefs.reduce;localStorage.setItem('reduce',prefs.reduce);draw();break
 case 'search':go('projects');$('projectSearch').focus();break
 case 'filter':filter=arg;$('filters').innerHTML=filterTabs();$('results').innerHTML=filtered();break
 case 'fab':await api.fab(arg);break
 case 'folder':await api.folder(arg);break
 case 'open':openRecord(projects.find(v=>v.id===arg));break
 case 'board':{
    const link=document.querySelector('[data-a="board:'+arg+'"]')
    if(link){link.disabled=true;link.textContent='正在打开…'}
    try{toast(await api.open(arg))}
    finally{if(link){link.disabled=false;link.textContent='在 EDA 中打开'}}
    break
 }
 case 'back':go(previous);break
 case 'reuse':autonomous=!!selected.design;draft.goal=selected.goal;go('home');break
 case 'guide':dialog('使用帮助','<p>打开并登录嘉立创 EDA 专业版，选择可用模型（Ctrl + M）。使用快速模板填写设计需求，点开始设计或按 Ctrl + Enter，在确认页核实后新建工程。只支持 USB-C 限定任务。任务进行中请不要操作新窗口。工程审板查看已核验项目。</p>');break
 }
}
document.addEventListener('click',e=>{const b=e.target.closest('[data-a]');if(b&&!b.disabled)action(b.dataset.a).catch(showError)})
document.addEventListener('input',e=>{
 if(e.target.id==='prompt'){draft.goal=e.target.value;if($('profileHint'))$('profileHint').textContent=draft.goal.trim()===f103Goal?'已启用 DS5319 Rev 20 专项核对 · 最多 4 次模型请求':'通用规划 · 未启用完整 STM32 专项核对'}
 if(e.target.id==='projectSearch'){query=e.target.value;$('results').innerHTML=filtered()}
})
document.addEventListener('keydown',e=>{
 if(!$('sheet').open&&!e.isComposing&&e.ctrlKey){
 if(e.key.toLowerCase()==='m'){e.preventDefault();action('choose').catch(showError)}
 if(e.key==='Enter'&&page==='home')action('start').catch(showError)
 if(e.key.toLowerCase()==='k')action('search').catch(showError)
 }
})
api.listen(v=>{
 const o=projects.find(i=>i.id===v.id)
 if(o)Object.assign(o,v);else projects.unshift(v)
 if(page==='detail'&&selected.id===v.id)draw(true)
 else{nav();if(page==='projects')$('results').innerHTML=filtered();if(page==='home')$('homeRows').innerHTML=rows(projects.slice(0,3))}
 if(v.status!=='run')toast(v.status==='ok'?'工程验收通过':'任务未通过，请检查回执')
})
api.list().then(s=>{projects=s.projects;root=s.root;draw();return refresh()}).catch(showError)
