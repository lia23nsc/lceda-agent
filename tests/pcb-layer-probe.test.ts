import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkCoupon,checkGerber,projectGuard,trialLayers} from '../scripts/pcb-layer-probe.ts';

const ids=[1,15,16,2];
function snapshot(ids=[1,15,16,2]){
  return {
    count:ids.length,layers:ids.map(id=>({id,type:'SIGNAL',layerStatus:1})),
    stackup:{unit:'mm',totalThickness:1.6,layers:ids.map((layerId,zIndex)=>({kind:'copper',zIndex,layerId,thickness:0.035}))},
    outline:1, drc:true, ratlines:0,
    lines:ids.map((layer,index)=>({layer,net:'PROBE',x:200,y:-200,endX:400+40*index,endY:-200,width:10})),
    vias:[{net:'PROBE',x:200,y:-200,diameter:30,hole:15,type:0,blind:null}],
    pours:[{layer:15,net:'PROBE'}],poured:[{layer:15,net:'PROBE',fills:1}],
  };
}

test('探针按实际叠层核对每条铜线和通孔，缺失的内层填充不能用区域定义代替',()=>{
  const stable=checkCoupon(ids,snapshot(),snapshot());
  assert.equal(stable.throughVia,true);
  assert.equal(stable.filledInnerCopper,true);
  assert.equal(stable.blindBuriedVia,'untested');
  assert.equal(stable.stackup,true);
  for(const mutate of [
    (s:ReturnType<typeof snapshot>)=>{s.vias[0]!.type=1},
    (s:ReturnType<typeof snapshot>)=>{s.lines[2]!.layer=15},
    (s:ReturnType<typeof snapshot>)=>{s.lines.pop()},
    (s:ReturnType<typeof snapshot>)=>{s.poured[0]!.fills=0},
    (s:ReturnType<typeof snapshot>)=>{s.pours.push(s.pours[0]!)},
    (s:ReturnType<typeof snapshot>)=>{s.layers[1]!.type='PLANE'},
    (s:ReturnType<typeof snapshot>)=>{s.stackup.layers[1]!.thickness=0.07},
    (s:ReturnType<typeof snapshot>)=>{s.stackup.layers[1]!.zIndex=3},
    (s:ReturnType<typeof snapshot>)=>{s.drc=false},
    (s:ReturnType<typeof snapshot>)=>{s.ratlines=1},
  ]){
    const bad=snapshot(); mutate(bad);
    assert.equal(checkCoupon(ids,snapshot(),bad).verified,false);
    assert.equal(checkCoupon(ids,bad,snapshot()).verified,false);
  }
});

test('未知叠层不能用活动层列表推断物理顺序',()=>{
  const missing={...snapshot(),stackup:null};
  assert.equal(checkCoupon(ids,missing,missing).stackup,false);
  assert.equal(checkCoupon(ids,missing,missing).verified,false);
});

test('SDK 未绑定盲孔规则时可能返回空串，未带网名的填充仍需唯一关联区域',()=>{
  const stable=snapshot();
  const raw={...stable,vias:[{...stable.vias[0]!,blind:''}],poured:[{layer:15,fills:1}]};
  assert.equal(checkCoupon(ids,raw,stable).throughVia,true);
  assert.equal(checkCoupon(ids,raw,stable).filledInnerCopper,true);
  assert.equal(checkCoupon(ids,raw,raw).filledInnerCopper,false);
  assert.equal(checkCoupon(ids,{...raw,poured:[{layer:15,fills:1,net:'OTHER'}]},stable).filledInnerCopper,false);
});

test('试片绘制前拦截 4 层激活但仍残留 2 层叠层、顺序颠倒或缺失叠层',()=>{
  const stale=snapshot();stale.stackup.layers.splice(1,2);
  assert.throws(()=>trialLayers(stale,4));
  assert.throws(()=>trialLayers({...snapshot(),stackup:null},4));
  assert.throws(()=>trialLayers(snapshot([1,16,15,2]),4));
  assert.deepEqual(trialLayers(snapshot(),4),ids);
  assert.equal(checkCoupon(ids,stale,stale).stackup,false);
  assert.equal(checkCoupon(ids,stale,stale).verified,false);
  stale.layers[1]!.layerStatus=0;
  assert.throws(()=>trialLayers(stale,4));
  assert.throws(()=>trialLayers({...snapshot(),count:6},4));
});

test('工程或文档 UUID 变化时阻止探针写入',async()=>{
  let writes=0;
  const run=new Function('eda','write',`return (async()=>{${projectGuard('project','pcb')}await guard();write();})()`);
  for(const [uuid,doc,parent] of [['other','pcb','project'],['project','other','project'],['project','pcb','other']]){
    await assert.rejects(run({dmt_Project:{getCurrentProjectInfo:()=>({uuid})},
      dmt_SelectControl:{getCurrentDocumentInfo:()=>({uuid:doc,parentProjectUuid:parent})}},()=>writes++));
  }
  assert.equal(writes,0);
});

const header='%FSLAX45Y45*%\n%MOMM*%\n';
const region='G36*\nG01X254000Y-254000D02*\nG01X762000Y-254000D01*\nG01X762000Y-762000D01*\nG01X254000Y-762000D01*\nG01X254000Y-254000D01*\nG37*\n';
const outline=header+'G01X0Y0D02*\nG01X2032000Y0D01*\nG01X2032000Y-1524000D01*\nG01X0Y-1524000D01*\nG01X0Y0D01*\nM02*';
const pth=';TYPE=PLATED\nM48\nMETRIC,LZ,0000.00000\nT01C0.38100\n%\nG90\nT01\nX5.08Y-5.08\nM30';
const rim='G01X264160Y-751840D02*\nG01X264160Y-264160D01*\nG01X751840Y-264160D01*\nG01X751840Y-751840D01*\nG01X264160Y-751840D01*\n';
const inset='G36*\n'+rim+'G37*\nG54D10*\n'+rim;
const trace=(i:number)=>header+'%ADD10C,0.2032*%\n%ADD11C,0.762*%\n%ADD12C,0.254*%\n'+(i===1?region:'')+
  'G54D11*\nG01X508000Y-508000D03*\nG54D12*\nG01X508000Y-508000D02*\nG01X'+((400+40*i)*2540)+'Y-508000D01*\nM02*';
const files=[['Gerber_TopLayer.GTL',trace(0)],['Gerber_Inner1.G1',trace(1)],['Gerber_Inner2.G2',trace(2)],
  ['Gerber_BottomLayer.GBL',trace(3)],['Gerber_BoardOutlineLayer.GKO',outline],['Drill_PTH_Through.DRL',pth]] as [string,string][];
test('诊断 Gerber 逐层匹配走线与镀通孔，拒绝空层、错层、重复层、伪钻孔和板框',()=>{
  assert.equal(checkGerber(files,4).verified,true);
  for(const [at,wrong] of [[1,trace(0)],[1,'G04 '+trace(1).replaceAll('\n',' ')],[1,trace(1).replace('MOMM','MOIN')],
    [1,trace(1).replace(region,'')],[1,trace(1).replaceAll('762000','862000')],[2,'M02*'],[4,trace(0)],
    [5,pth.replace('5.08','50.8')],[5,pth.replace('TYPE=PLATED','TYPE=NON_PLATED')]] as const){
    const bad=structuredClone(files);
    bad[at]![1]=wrong;
    assert.equal(checkGerber(bad,4).verified,false);
  }
  assert.equal(checkGerber([...files,files[1]!],4).verified,false);
  assert.equal(checkGerber([...files,['Gerber_Inner3.G3',trace(1)]],4).verified,false);
  assert.equal(checkGerber(files,6).verified,false);
});

test('正片铺铜可由内缩 4 mil 的实心区域与 8 mil 同形线框共同形成，二者缺一不可',()=>{
  const actual=structuredClone(files);
  const inner=trace(1).replace(region,inset);
  actual[1]![1]=inner;
  assert.equal(checkGerber(actual,4).verified,true);
  for(const defect of [inner.replace('G36*\n'+rim+'G37*\n',''),inner.replace('G54D10*\n'+rim,''),
    inner.replace('0.2032','0.1524'), inner.replace('G54D10','G54D11'),inner.replace('751840','754380'),
    inner.replace('G36*','%LPC*%\nG36*'),inner.replace('D03*','D02*'),inner.replace('0.254','0.1016')]){
    actual[1]![1]=defect;
    assert.equal(checkGerber(actual,4).verified,false);
  }
});

test('6/8 层离线试片逐层核对，漏掉末内层通孔焊环或线路均拒绝',()=>{
  for(const order of [[1,15,16,17,18,2],[1,15,16,17,18,19,20,2]]){
    const board=snapshot(order),count=order.length;
    assert.deepEqual(trialLayers(board,count),order);
    assert.equal(checkCoupon(order,board,board).verified,true);
    const copper=order.map((_,i):[string,string]=>[i===0?'top.gtl':i===count-1?'bottom.gbl':`inner.g${i}`,trace(i)]);
    const all=[...copper,...files.slice(4)];
    assert.equal(checkGerber(all,count).verified,true);
    all[count-2]![1]=trace(count-2).replace('D03*','D02*');
    assert.equal(checkGerber(all,count).verified,false);
    const changed=structuredClone(board); changed.lines.splice(count-2,1);
    assert.equal(checkCoupon(order,board,changed).verified,false);
  }
});
