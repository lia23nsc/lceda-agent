'use strict'
const $=id=>document.getElementById(id)
const h=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const ic=(name,n=18)=>`<svg class="ico" style="width:${n}px;height:${n}px" aria-hidden="true"><use href="#i-${name}"></use></svg>`
const btn=(act,text,cls='',title='')=>`<button type="button" data-a="${act}" class="${cls}" ${title?`aria-label="${h(title)}" title="${h(title)}"`:''}>${text}</button>`
const ico=(a,i,t,cls='')=>btn(a,ic(i),'icoBtn '+cls,t)
const templates=[
 {title:'USB-C 取电板',sub:'5 V 直出 · 电源指示灯',a:50,b:0},
 {title:'3.3 V 稳压电源',sub:'LDO 稳压 · 输入输出滤波',a:50,b:0},
 {title:'双路供电板',sub:'3.3 V + 5 V · 独立排针',a:50,b:30}
]
const pages={home:'设计工作台',projects:'我的工程',templates:'设计模板',review:'工程审板',model:'模型管理',setting:'偏好设置',detail:'设计详情'}
const names=['USB-C 5 V 取电板','3.3 V 低压差稳压板','USB-C 双路电源板']
const def=(t=2)=>({t,a:templates[t].a,b:0+templates[t].b,limit:100})
function toast(text){$('toast').textContent=text;$('toast').classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').classList.remove('show'),2500)}
function close(){
 const node=$('sheet')
 if(node.open)node.close()
 node.classList.remove('wide');modalAction=null
}
function dialog(title,body,foot='',action=null){
  close();modalAction=action
  $('sheet').innerHTML=`<div class="between diaTop"><h2 id="dialogTitle">${title}</h2>${ico('close','x','关闭')}</div>${body}`+(foot?`<div class="diaBottom">${foot}</div>`:'')
  $('sheet').showModal()
  $('sheet').scrollTop=0
}
const footer=(text,danger=false)=>btn('close','取消','btn')+btn('confirm',text,'primary'+(danger?' danger':''))
const tag=status=>`<span class="tag ${status}">${tags[status]}</span>`
function iconBox(t){return `<span class="bicon t${t}">${ic('circuit-board')}</span>`}
function nav(){
 let item=(p,i,x='')=>btn('go:'+p,ic(i)+pages[p]+x,'navItem '+(p===page?'active':''))
 $('smallClose').innerHTML=ic('x')
 $('nav').innerHTML=btn('new',ic('plus',19)+'新建设计','navNew')+item('home','layout-dashboard')+item('projects','folder-open',`<small>${projects.length}</small>`)+item('templates','layout-grid')+item('review','scan-line')+
 (projects.length?`<div class="sideGroup"><p>最近工程</p>${projects.slice(0,4).map(v=>btn('open:'+v.id,ic('circuit-board',16)+`<span class="ellipsis">${h(v.name)}</span>`,'navItem sideRecent '+(selected===v&&page==='detail'?'active':''))).join('')}</div>`:'')
 $('foot').innerHTML=item('model','cpu')+item('setting','settings')+`<div class="identity row"><span class="avatar">L</span><div>本地工作区<p>Desktop · P10</p></div></div>`
 $('head').innerHTML=`<div class="row thin">${ico('collapse',document.body.classList.contains('slim')?'panel-left-open':'panel-left','切换侧栏')}<span class="divider"></span>${page==='detail'?btn('back',ic('arrow-left',16)+'返回','link')+'<span class="grey">/</span>':''}<h2>${pages[page]}</h2></div><div class="row thin">${running()&&page!=='detail'?btn('open:'+running().id,'建板中','preview'):''}${btn('search',ic('search',16)+'<span>搜索工程</span> <kbd>Ctrl K</kbd>','searchBtn','搜索工程')}<span class="divider"></span>${btn('env',ic('monitor',15)+connection(),'preview')}${ico('guide','circle-help','使用帮助')}</div>`
}
const wires=()=>`<div aria-hidden="true" class="wires">${[0,1].map(i=>`<svg viewBox="0 0 510 195" preserveAspectRatio="none"><defs><pattern id="d${i}" width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="#accfff" opacity=".55"/></pattern><linearGradient id="w${i}"><stop stop-color="#83b9ff" stop-opacity=".2"/><stop offset="1" stop-color="#438cff" stop-opacity=".1"/></linearGradient></defs><path d="M0 0H322L236 170H0Z" fill="url(#d${i})"/>${[[-5,206,57,359,1],[14,192,79,302,1],[65,97,109,207,0],[85,78,129,159,1],[46,276,29,397,0],[31,138,58,175,0]].map(([y,x,e,z,d])=>`<g stroke="url(#w${i})" stroke-width="1.25" fill="none"><path d="M-5 ${y}H${x}L${x+Math.abs(e-y)} ${e}H${z}"/></g><circle cx="${z}" cy="${e}" r="${d?3:2.5}" stroke="#c3dcff" stroke-width="1.25" fill="${d?'#f4f9ff':'#c3dcff'}"/>`).join('')}</svg>`).join('')}</div>`
function cards(){
 return `<div class="templates">${templates.map(({title,sub},i)=>btn('template:'+i,`<div class="picture t${i}"><img src="${art[i]}" alt=""></div><div class="cardCopy"><div><h3>${title}</h3><p>${sub}</p></div>${ic('arrow-up-right',17)}</div>`,'card')).join('')}</div>`
}
function rows(list){
 return list.length?`<div class="list">${list.map(v=>`<div class="entry">`+btn('open:'+v.id,`${iconBox(v.t)}<span class="ellipsis">${h(v.name)}</span><span class="grey small modelName">${h(v.modelLabel||'qwen2.5:7b')}</span>${stateTag(v)}<span class="date">${stamp(v.created)}</span>`,'open')+ico('folder:'+v.id,'folder-open','打开本地目录','more')+'</div>').join('')}</div>`:`<div class="empty">${ic('folder-open',35)}暂无匹配工程${btn('new','新建设计','btn')}</div>`
}
const headline=(title,sub,act='')=>`<div class="pageTop between wrap"><div><h1>${title}</h1><p>${sub}</p></div>${act}</div>`
function home(){
 return `<div class="intro"><h1>今天想设计什么？</h1><p>${h(currentModel()?.label||"选择模型后")} 解析需求，嘉立创 EDA 创建独立工程</p></div>
 <div class="row" style="justify-content:center;margin-bottom:12px">${btn("auto","自主原理图",autonomous?"primary":"btn")}${btn("research",ic("file-text",16)+" 回执复核","btn")}${btn("f103","STM32 最小系统","btn")}${btn("quick","快速参考",autonomous?"btn":"primary")}</div>${autonomous?'<p class="sub" id="profileHint" style="text-align:center;margin-bottom:10px">'+(draft.goal.trim()===f103Goal?'已启用 DS5319 Rev 20 专项核对 · 最多 4 次模型请求':'通用规划 · 未启用完整 STM32 专项核对')+'</p>':''}<section class="composer"><textarea id="prompt" maxlength="${autonomous?3000:500}" aria-label="硬件设计需求" placeholder="${autonomous?'描述板卡功能、供电、接口和指定型号，先生成方案供你核对':'填写 USB-C 取电需求'}">${h(draft.goal)}</textarea>
 <div class="between bar"><div class="row thin">${btn('choose',ic(currentModel()?.local?'cpu':'cloud',17)+h(currentModel()?.label||'选择模型')+ic('chevron-down',14),'modelPick')}${autonomous?'':btn('params',ic('sliders-horizontal',16)+'<span>设计参数</span>','configure','设计参数')}</div>
 <div class="row"><span class="shortcut">Ctrl + Enter</span>${btn('start',(autonomous?'规划方案':'开始设计')+ic('arrow-up',19),'primary start')}</div></div></section>
 <section class="block"><div class="between blockhead"><h2>快速开始</h2>${btn('go:templates','全部模板'+ic('chevron-right',15),'link')}</div>${cards()}</section>
 <section class="block"><div class="between blockhead"><h2>最近工程</h2>${btn('go:projects','查看全部'+ic('chevron-right',15),'link')}</div><div id="homeRows">${rows(projects.slice(0,3))}</div></section>`
}
const tabs=(list,value,action)=>`<div class="tabs">${list.map(([k,v])=>btn(action+':'+k,v,k===value?'on':'')).join('')}</div>`
function projectPage(){
 return headline('我的工程','本机任务与嘉立创工程记录',btn('new',ic('plus')+'新建设计','primary'))+`<div class="filter between wrap"><div id="filters">${filterTabs()}</div><input type="search" placeholder="搜索工程名称" class="textField projectSearch" aria-label="搜索工程名称" id="projectSearch" value="${h(query)}"></div><div id="results">${filtered()}</div>`
}
function filterTabs(){return tabs([['all','全部'],['ok','已完成'],['run','运行中'],['failed','未通过'],['interrupted','中断']],filter,'filter')}
function filtered(){return rows(projects.filter(v=>(filter==='all'||v.status===filter)&&v.name.toLowerCase().includes(query.trim().toLowerCase())))}
function templatePage(){
 return headline('设计模板','选择一种供电方案，自动填入可修改的需求。')+cards()+`<div class="block panel pad stack"><h2>如何选择？</h2>${['需要直接使用 USB 的 5 V 电源，板上保留指示灯。','为 3.3 V 负载供电，考虑稳压器和滤波电容。','需要两种电压分别输出，用负载预算检查总电流。'].map((s,t)=>`<div class="row">${iconBox(t)}<div class="flex"><strong>${templates[t].title}</strong><p class="sub">${s}</p></div>${btn('template:'+t,'使用模板','btn')}</div>`).join('')}</div>`
}
function draw(keep=false){
  document.body.classList.toggle('reduce',prefs.reduce);nav()
  $('main').className=page==='home'?'welcome':''
  const y=keep?$('main').scrollTop:0
  $('main').innerHTML=(page==='home'?wires():'')+'<div class="content">'+({home,projects:projectPage,templates:templatePage,model:modelPage,setting:settings,review:reviewPage,detail:details})[page]()+'</div>'
  $('main').scrollTop=y
  document.title='LCEDA Agent · '+pages[page]
}
