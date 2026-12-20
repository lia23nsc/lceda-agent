import assert from 'node:assert/strict'
import {readFileSync,lstatSync,realpathSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {createHash} from 'node:crypto'
import type {PinNet} from '../../lceda/schematic-netlist.ts'

type Reference={taskId:string,revision:number,roles:Record<string,string>}
type RecordData={stage:string,result:{project?:string,session?:string,parts?:string[],nets?:PinNet[],closed?:boolean,saved?:boolean,errors?:number}}
type Fixture={mode:string,input:{taskId:string,revision:number,nets:PinNet[],parts:string[]},records:RecordData[],stage:string}
export function verifyFixture(data:Fixture,reference:Reference){
  assert.equal(data.mode,'fixture')
  assert.equal(data.stage,'REOPEN')
  assert(reference.taskId&&reference.revision>0&&data.input.taskId===reference.taskId&&data.input.revision===reference.revision)
  assert.deepEqual(data.records.map(r=>r.stage),['PROJECT','SELECT','PLACE','WIRE','REVIEW','CLOSE','REOPEN','CLOSE'])
  const [start,select,place,wire,review,closed,reopen,end]=data.records.map(r=>r.result)
  assert(start.project&&start.session&&reopen.session&&start.session!==reopen.session)
  for(const [i,{result}] of data.records.entries()){
    assert.equal(result.project,start.project)
    assert.equal(result.session,i<6?start.session:reopen.session)
  }
  assert.equal(review.errors,0)
  assert.equal(review.saved,true)
  assert.equal(closed.closed,true)
  assert.equal(end.closed,true)
  assert(data.input.parts.length>0)
  assert.deepEqual(select.parts,data.input.parts)
  assert.deepEqual(place.parts,data.input.parts)
  const expected=new Map<string,string[]>()
  for(const [pin,role] of Object.entries(reference.roles)){
    assert(pin&&role)
    expected.set(role,[...(expected.get(role)??[]),pin].sort())
  }
  assert(expected.size>0)
  for(const nets of [data.input.nets,wire.nets,review.nets,reopen.nets]){
    assert(Array.isArray(nets))
    const groups=new Map<string,string[]>()
    for(const n of nets){
      assert(Array.isArray(n.pins)&&n.pins.length>=2&&!groups.has(n.name))
      groups.set(n.name,[...n.pins].sort())
    }
    assert.deepEqual(groups,expected)
  }
  return {mode:'fixture',status:'offline-connectivity-only'}
}
export function verifyRun(root:string){
  assert.equal(realpathSync(root),resolve(root))
  const read=(name:string)=>{
    const file=join(root,name)
    assert(lstatSync(file).isFile())
    return readFileSync(file)
  }
  const manifest=JSON.parse(read('manifest.json').toString())
  function checked(name:string){
    const bytes=read(name)
    assert.equal(bytes.length,manifest[name].bytes)
    assert.equal(createHash('sha256').update(bytes).digest('hex'),manifest[name].sha256)
    return JSON.parse(bytes.toString())
  }
  return verifyFixture(checked('fixture.json'),checked('reference.json'))
}
