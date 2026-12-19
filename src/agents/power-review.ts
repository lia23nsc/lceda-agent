import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {listZipEntries,readZipEntry} from '../lceda/zip-image.ts';
import {TranscriptStore} from '../agent/transcript.ts';
import {AUTO_ID} from '../design/recipes/typec-selection.ts';
import {verifyReferenceRound} from './typec-reference.ts';
import {auditBoard,type BoardRules,type CopperEvidence} from '../kernel/layout/board-rules.ts';

export function edgeReview(outline:string,table:string,ref='J1') {
  const commands=outline.split(/\r?\n/).map(line=>line.trim()).filter(line=>line&&!line.startsWith('G04 '));
  if(commands[0]!=='%FSLAX45Y45*%' || commands[1]!=='%MOMM*%' || commands.at(-1)!=='M02*')
    throw Error('板框格式或单位不受支持');
  const points=commands.slice(2,-1).filter(line=>!/^%ADD\d+C,[\d.]+\*%$|^G75\*$|^G54D\d+\*$/.test(line))
    .map((line,index)=>{
      const match=/^G01X(-?\d{1,9})Y(-?\d{1,9})D0([12])\*$/.exec(line);
      if(!match || match[3]!== (index===0?'2':'1')) throw Error('只支持单个直线矩形板框');
      return {x:Number(match[1])/100000,y:Number(match[2])/100000};
    });
  const xs=points.map(point=>point.x),ys=points.map(point=>point.y);
  if(points.length!==5 || xs[0]!==xs[4] || ys[0]!==ys[4] || new Set(xs).size!==2 || new Set(ys).size!==2 ||
    new Set(points.map(point=>JSON.stringify(point))).size!==4 ||
    points.slice(1).some((point,index)=>(point.x===xs[index])===(point.y===ys[index])))
    throw Error('板框未闭合或非矩形');
  const rows=table.replace(/^\uFEFF/,'').split(/\r?\n/).map(line=>line.split('\t').map(cell=>cell.replace(/^"(.*)"$/,'$1')));
  const header=rows.shift()!;
  const connectors=rows.filter(row=>row[header.indexOf('Designator')]===ref);
  if(connectors.length!==1) throw Error('缺少唯一 '+ref);
  const field=(name:string)=>connectors[0]![header.indexOf(name)]??'';
  const coordinate=(column:string)=>{
    const value=connectors[0]![header.indexOf(column)];
    if(!value || !/^-?\d+(?:\.\d+)?mm$/.test(value)) throw Error('贴片坐标单位错误');
    return Number(value.slice(0,-2));
  };
  const midX=coordinate('Mid X'),midY=coordinate('Mid Y');
  const edgeMm={left:midX-Math.min(...xs),right:Math.max(...xs)-midX,top:Math.max(...ys)-midY,bottom:midY-Math.min(...ys)};
  for(const key of Object.keys(edgeMm) as Array<keyof typeof edgeMm>){
    if(edgeMm[key]<0) throw Error(ref+' 中心超出最终板框');
    edgeMm[key]=Number(edgeMm[key].toFixed(5));
  }
  return {ref,device:field('Device'),footprint:field('Footprint'),side:field('Layer'),rotation:field('Rotation').trim()?Number(field('Rotation')):NaN,
    edgeMm,nearestMm:Math.min(...Object.values(edgeMm)),mechanical:'需核对接口朝向、开口尺寸和插拔空间'};
}

export async function powerReview(dir:string,profile?:string){
  const verified=await verifyReferenceRound({dir,modelId:AUTO_ID});
  if(!verified.ok) throw Error(verified.error.message);
  const files=verified.value.files;
  const read=(kind:string)=>{
    const file=files.find(item=>item.kind===kind);
    if(!file) throw Error('缺少制造文件 '+kind);
    const bytes=readFileSync(file.path);
    if(createHash('sha256').update(bytes).digest('hex')!==file.sha256) throw Error('制造文件已变化');
    return bytes;
  };
  const archive=read('gerber');
  const entries=listZipEntries(archive).filter(entry=>/\.gko$/i.test(entry.name));
  if(entries.length!==1 || entries[0]!.uncompressedSize>1048576) throw Error('板框文件缺失或不唯一');
  const outline=readZipEntry(archive,entries[0]!);
  if(!outline) throw Error('无法读取板框');
  const csv=read('pickplace');
  const table=csv.toString(csv.readUInt16LE(0)===0xfeff?'utf16le':'utf8');
  const connector=edgeReview(outline.toString(),table);
  const events=TranscriptStore.load(verified.value.transcriptPath).events;
  const route=events.slice().reverse().find(event=>event.ev==='step' && event.tool==='eda_pcb_route');
  const exits=route?.ev==='step'?(route.result as {padExits?:{checked:number;unknown:number;diagonal:unknown[];corrected?:number}})?.padExits:null;
  const copper=route?.ev==='step'?(route.result as {copper?:CopperEvidence})?.copper:undefined;
  const regulated=verified.value.nets.some(n=>n.name==='3V3');
  const rules:BoardRules=profile?JSON.parse(readFileSync(profile,'utf8')):{
    connectors:[],rails:(regulated?['VBUS_5V','3V3','GND']:['VBUS_5V','GND']).map(net=>({net,minMil:null})),
    capacitors:regulated?[
      {supply:'VBUS_5V',ground:'GND',powerPins:['U1.3','C1.1'],returnPins:['U1.1','C1.2'],maxMm:null},
      {supply:'3V3',ground:'GND',powerPins:['U1.2','C2.1'],returnPins:['U1.1','C2.2'],maxMm:null}
    ]:[]
  };
  const parts=[...new Set(rules.connectors.map(r=>r.ref))].map(ref=>edgeReview(outline.toString(),table,ref));
  const checks=auditBoard(parts,copper,rules);
  if(!rules.connectors.length) checks.unshift({check:'J1 overhangMm',status:'unknown',measured:null,reason:'缺少机械约束'});
  return {connector,checks,components:verified.value.placements.length,nets:verified.value.nets.length,
    padExits:exits?{checked:exits.checked,unknown:exits.unknown,diagonal:exits.diagonal.length,corrected:exits.corrected}:null};
}
