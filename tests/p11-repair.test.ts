import test from 'node:test';
import assert from 'node:assert/strict';
import {missingWires,repairWiring,verifiedBranches,verifiedPlacedPins,verifyRecoverySheet} from '../src/agents/open-repair.ts';
import {checkF103} from '../src/agents/f103.ts';

test('恢复已放置器件按脚号核对实时坐标、方向和名称，不接受同名移动或缺脚',()=>{
  const saved=[{number:'1',name:'VDD',side:'left',at:[80,100]},{number:'2',name:'GND',side:'right',at:[120,100]}];
  const live=saved.map(p=>({pinNumber:p.number,pinName:p.name,side:p.side,x:p.at[0],y:p.at[1]}));
  assert.deepEqual(verifiedPlacedPins(saved,[live[1],live[0]]),[saved[1],saved[0]]);
  for(const diff of [{x:90},{y:105},{x:NaN},{side:'right'},{pinName:'VCC'},{pinNumber:'2'}])
    assert.throws(()=>verifiedPlacedPins(saved,[{...live[0],...diff},live[1]]),/引脚/);
  assert.throws(()=>verifiedPlacedPins(saved,live.slice(1)),/引脚/);
  assert.throws(()=>verifiedPlacedPins([{...saved[0],at:[]},saved[1]],live),/引脚/);
  assert.throws(()=>verifiedPlacedPins([],[]),/引脚/);
});

test('空线修复和部分支线恢复均先核实图框并要求回执通过范围检查',async()=>{
  const input={nets:[{name:'GND',pins:['J1.1','J2.1']}],powerSymbols:false,documentWire:true};
  const frame={minX:-100,minY:0,maxX:1100,maxY:830};
  const sheet={minX:-65,minY:120,maxX:1065,maxY:795};
  for(const partial of [false,true]){
    const stages:string[]=[];
    const call=async(stage:string,tool:string,args:Record<string,unknown>)=>{
      stages.push(stage);
      if(stage==='SHEET'){
        assert.equal(tool,'eda_inspect');
        assert.deepEqual(args,{sheet:true});
        return {frame};
      }
      assert.equal(tool,'eda_wiring');
      assert.deepEqual(args,{...input,sheet,resumeBranches:partial});
      return {wiringVerified:true,sheetVerified:true};
    };
    await repairWiring(call,input,partial);
    assert.deepEqual(stages,['SHEET','WIRE']);
    await assert.rejects(repairWiring(async stage=>stage==='SHEET'?{frame}:{wiringVerified:true},input,partial),/图框/);
    await assert.rejects(repairWiring(async stage=>stage==='SHEET'?{frame}:{sheetVerified:true},input,partial),/网络/);
    await assert.rejects(repairWiring(async stage=>{assert.equal(stage,'SHEET');return {};},input,partial),/图框/);
  }
});

test('恢复时原规划、放置前图框和失败连线回执中的边界均不可替换',()=>{
  const frame={minX:0,minY:0,maxX:1170,maxY:830};
  const area={minX:35,minY:120,maxX:1135,maxY:795};
  const placed={input:{sheet:true},r:{ok:true,data:{frame}}};
  const failed={input:{sheet:area},r:{ok:false}};
  const legacy={input:{},r:{ok:false}};
  const changed={...frame,minY:10};
  verifyRecoverySheet(frame,{area},[placed,failed]);
  verifyRecoverySheet(changed,undefined,[legacy]);
  assert.throws(()=>verifyRecoverySheet(changed,undefined,[placed]),/图框/);
  assert.throws(()=>verifyRecoverySheet(changed,undefined,[legacy,failed]),/图框/);
  assert.throws(()=>verifyRecoverySheet(changed,{area},[legacy]),/图框/);
  assert.throws(()=>verifyRecoverySheet(changed,undefined,[{plan:{area}}]),/图框/);
  assert.throws(()=>verifyRecoverySheet(changed,undefined,[{r:{ok:true,data:{snapshot:{frame}}}}]),/图框/);
  assert.throws(()=>verifyRecoverySheet(frame,{area},[{...failed,input:{sheet:{...area,maxX:1130}}}]),/图框/);
  assert.throws(()=>verifyRecoverySheet(frame,undefined,[{...placed,r:{ok:true,data:{}}}]),/图框/);
});

test('原图框变化时空线及部分支线恢复在清意图和写入前停止',async()=>{
  const input={nets:[{name:'GND',pins:['J1.1','J2.1']}],powerSymbols:false,documentWire:true};
  const plan={area:{minX:35,minY:120,maxX:1135,maxY:795}};
  for(const partial of [false,true]){
    const stages:string[]=[];
    await assert.rejects(repairWiring(async stage=>{
      stages.push(stage);
      const frame={minX:0,minY:10,maxX:1170,maxY:830};
      if(stage==='SHEET')verifyRecoverySheet(frame,partial?undefined:plan,partial?[{input:{sheet:plan.area},r:{ok:false}}]:[]);
      return {frame,wiringVerified:true,sheetVerified:true};
    },input,partial),/图框/);
    assert.deepEqual(stages,['SHEET']);
  }
});

test('只修复身份一致且官方空网表和零线同时成立的工程',()=>{
  const n=[{name:'A',pins:['J1.1','J2.1']}];
  const p=['J1','J2'].map(designator=>({designator,componentId:designator}));
  const a=p.map(v=>({designator:v.designator,id:v.componentId}));
  assert.equal(missingWires(n,n,[],p,a,0).documentWire,true);
  for(const observed of [null,n])assert.throws(()=>missingWires(n,n,observed,p,a,0));
  assert.throws(()=>missingWires(n,n,[],p,a,1));
  assert.throws(()=>missingWires(n,n,[],p,a.slice(1),0));
  assert.throws(()=>missingWires(n,[],[],p,a,0));
});

test('F103 LQFP48 缺失供电脚、调试脚并网和错封装均阻断',()=>{
  const pins=Array.from({length:48},(_,i)=>({number:String(i+1),name:'P'}));
  const labels:Record<string,string>={1:'VBAT',7:'NRST',8:'VSSA',9:'VDDA',23:'VSS_1',24:'VDD_1',34:'PA13',35:'VSS_2',36:'VDD_2',37:'PA14',44:'BOOT0',47:'VSS_3',48:'VDD_3'};
  for(const p of pins)p.name=labels[p.number]??'P';
  const nets=['1 9 24 36 48','8 23 35 47','34','37','44','7'].map((s,i)=>({name:'N'+i,pins:s.split(' ').map(x=>'U1.'+x)}));
  checkF103('U1',pins,nets);
  assert.throws(()=>checkF103('U1',pins.map(p=>p.number==='7'?{...p,name:'PA7'}:p),nets));
  assert.throws(()=>checkF103('U1',pins.slice(1),nets));
  assert.throws(()=>checkF103('U1',pins,nets.slice(1)));
  assert.throws(()=>checkF103('U1',pins,[...nets.slice(0,2),{name:'X',pins:['U1.34','U1.37']},...nets.slice(4)]));
});

test('部分中断只保留经实际支线和官方网表双重确认的引脚',()=>{
  const all=[{name:'GND',pins:['J1.2','J2.2']}];
  const live=[{name:'GND',pins:['J1.2']}];
  const wire={net:'GND',points:[{x:1,y:2},{x:21,y:2}]};
  const pins=new Map([['J1.2',{geom:{x:1,y:2}}]]);
  assert.deepEqual([...verifiedBranches(all,live,[wire],pins)],['J1.2']);
  assert.throws(()=>verifiedBranches(all,live,[wire,wire],pins));
  assert.throws(()=>verifiedBranches(all,live,[wire],new Map()));
  assert.throws(()=>verifiedBranches(all,live,[{...wire,net:'VCC'}],pins));
  assert.throws(()=>verifiedBranches(all,[{name:'VCC',pins:['J1.2']}],[wire],pins));
});

test('两点支线允许四向正反存储，拒绝斜线、反向、零长和非规划长度',()=>{
  const nets=[{name:'N',pins:['U1.1']}],start={x:100,y:100};
  for(const [side,dx,dy] of [['left',-1,0],['right',1,0],['top',0,1],['bottom',0,-1]] as const){
    const pins=new Map([['U1.1',{geom:{...start,side}}]]);
    const check=(points:typeof start[])=>verifiedBranches(nets,nets,[{net:'N',points}],pins);
    const end=(n:number)=>({x:100+dx*n,y:100+dy*n});
    for(const length of [20,35,50,65,80,95,110]){
      for(const points of [[start,end(length)],[end(length),start]])assert(check(points).has('U1.1'));
    }
    for(const point of [end(-20),end(0),end(10),end(25),end(125),{x:120,y:120},{x:NaN,y:100}])
      for(const points of [[start,point],[point,start]])assert.throws(()=>check(points),/支线/);
  }
});

test('中断恢复识别正反存储的单条电源折线，兼容已有两点支线',()=>{
  for(const [name,side,dx,dy] of [['VCC','right',1,20],['3V3','left',-1,20],['GND','left',-1,-20]] as const){
    const nets=[{name,pins:['U1.1','U1.2']}];
    const pins=new Map([['U1.1',{geom:{x:100,y:100,side}}],['U1.2',{geom:{x:100,y:200}}]]);
    const straight={net:name,points:[{x:100,y:200},{x:120,y:200}]};
    for(const length of [20,35,50,65,80,95,110]){
      const x=100+dx*length;
      const path=[{x:100,y:100},{x,y:100},{x,y:100+dy}];
      for(const points of [path,[...path].reverse()]){
        assert.deepEqual([...verifiedBranches(nets,nets,[straight,{net:name,points}],pins)],nets[0].pins);
      }
    }
  }
});

test('中断恢复拒绝信号折线、方向不明、错误几何及重复或拆分的电源线',()=>{
  const start={x:100,y:100},corner={x:80,y:100},end={x:80,y:120};
  const path=[start,corner,end];
  function check(name:string,side:string|undefined,...paths:typeof path[]){
    const nets=[{name,pins:['U1.1']}];
    const pins=new Map([['U1.1',{geom:{...start,side}}]]);
    return verifiedBranches(nets,nets,paths.map(points=>({net:name,points})),pins);
  }
  for(const side of [undefined,'unknown','top','bottom','right'])assert.throws(()=>check('VDD',side,path));
  for(const name of ['SWCLK','GND'])assert.throws(()=>check(name,'left',path));
  for(const points of [
    [corner,start,end],[start,{x:80,y:101},end],[start,corner,{x:81,y:120}],
    [start,{x:75,y:100},{x:75,y:120}],[start,corner,{x:80,y:119}],
    [start,corner,{x:80,y:80}],[start,corner,end,{x:60,y:120}],
  ])assert.throws(()=>check('VDD','left',points));
  assert.throws(()=>check('VDD','left',path,path));
  assert.throws(()=>check('VDD','left',[start,corner],[corner,end]));
});
