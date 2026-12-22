import assert from 'node:assert/strict'
import {existsSync,mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {pcbFixture} from './research-pcb-fixture.ts'
import {boardRequest,buildPcb} from '../src/agents/research/pcb-project.ts'

test('板框和端口配置只接收明确的机械条件，拒绝项目、模型或写入控制字段',async()=>{
  const {request:{board,ports}}=await pcbFixture(),raw={version:1,board,ports}
  for(const invalid of [null,{...raw,version:2},{...raw,projectId:'user'},{...raw,ports:[...ports,...ports]},
    {...raw,ports:[{ref:'J1',edge:'side'}]},{...raw,ports:[{ref:'U1',edge:'top'}]},
    {...raw,ports:[{...ports[0],reverse:'true'}]},{...raw,board:{...board,marginMil:-1}},
    {...raw,board:{...board,maxX:30}},{...raw,board:{...board,gapMil:NaN}},
    {...raw,board:{...board,width:2}},{...raw,board:{...board,minThermalMm:0}}])assert(!boardRequest(invalid).ok)
  assert.deepEqual(boardRequest(raw),{ok:true,warnings:[],value:{board,ports}})
})

test('独立 PCB 会话只导入一次，保存后关闭并在另一会话只读重开，关闭失败不得继续',async t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),'pcb-test-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for(const fault of ['duplicate','mismatch','import','cleanup','reopened','ok']){
    const {target,components,pads,attrs,request:{board,ports},eda,state,read,events}=await pcbFixture()
    const all=components.splice(0),metal=pads.splice(0),labels=attrs.splice(0),closed:string[]=[],dir=join(root,fault)
    let round=0,active=''
    Object.assign(eda,{sys_Environment:{getUserInfo:()=>({ok:true})}})
    Object.assign(eda.dmt_Project,{getCurrentProjectInfo:()=>state.project?{uuid:state.project}:null,
      getReadyState:()=>state.project?'ready':'notLoaded',waitForReady:()=>true,
      openProject:(id:string)=>{state.project=id;state.active='a';return true}})
    Object.assign(eda.pcb_Document,{importChanges:()=>{
      events.push('import');components.push(...all);pads.push(...metal);attrs.push(...labels)
      if(fault==='import')throw Error('unknown')
      return true
    }})
    const io={list:async()=>[{sessionId:'user',status:'alive'},...(active?[{sessionId:active,status:'alive'}]:[])],
      open:async()=>{assert(!active);state.project='';if(++round===2&&fault==='reopened')pads[0].x++
        return active=fault==='duplicate'?'user':'pcb'+round},
      close:async(id:string)=>{assert.equal(active,id);closed.push(id);if(fault!=='cleanup')active='';return {sessionId:id,status:'closed'}},
      invoke:async(id:string,code:string)=>{assert.equal(id,active);return read(code)}}
    const bound={...target,binding:{...target.binding,pcbUuid:fault==='mismatch'?'other':'pcb'}}
    const result=await buildPcb(bound,{board,ports},dir,io)
    assert.equal(result.ok,fault==='ok',fault+JSON.stringify(result.ok?'':result.issues))
    assert.equal(existsSync(join(dir,'pcb-pass.json')),result.ok)
    assert.equal(events.filter(e=>e==='import').length,['duplicate','mismatch'].includes(fault)?0:1,fault+JSON.stringify(result.ok?'':result.issues))
    assert.equal(events.filter(e=>e==='save').length,['duplicate','mismatch','import'].includes(fault)?0:1)
    assert.deepEqual(closed,['duplicate','mismatch'].includes(fault)?[]:['import','cleanup'].includes(fault)?['pcb1']:['pcb1','pcb2'])
    if(!result.ok&&['duplicate','cleanup'].includes(fault))assert.equal(result.issues[0].code,'CLEANUP_PENDING')
    await buildPcb(bound,{board,ports},dir,io)
    assert(round<=2)
  }
})
