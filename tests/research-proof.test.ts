import {test} from 'node:test'
import assert from 'node:assert/strict'
import {evidenceRows,locateProof} from '../src/agents/research/cross.ts'

const pins=['A','GND','B','Y','VCC']
const reading={pins,minV:1.8,maxV:5.5,nf:100,logic:'AND',drive:'push-pull'}
const rows=pins.map((pin,i)=>`${i+1} ${pin} signal`).join('\n')
const sheet=['ABC package','Pin Functions',rows,'Positive-AND Gate',
  'VOH High-level output voltage','VOL Low-level output voltage',
  'Recommended Operating Conditions','Supply voltage 1.8 5.5 V','0.1 µF bypass capacitor'].join('\n')
const prove=(text:string,logic='AND')=>locateProof({...reading,logic},[{page:1,text}],'ABC')

test('六种门的资料只支持对应功能，exclusive-OR 不可作 OR 的证明',()=>{
  const gates=['AND','OR','XOR','NAND','NOR','XNOR']
  for(const title of [...gates,'Exclusive-OR','exclusive OR','exclusive‑NOR']){
    const logic=title.toUpperCase().replace(/^EXCLUSIVE./,'X')
    const doc=sheet.replace('Positive-AND',title)
    assert.equal(prove(doc,logic).fn.text,title+' Gate')
    for(const other of gates.filter(g=>g!==logic))assert.throws(()=>prove(doc,other))
    const picked=evidenceRows([{page:1,text:'DEMO\n'+title+' Gate'}],'DEMO')
    assert.equal(picked.at(-1)?.text,title+' Gate')
  }
  assert.throws(()=>prove(sheet+'\nThis is a NAND gate.'))
  assert.throws(()=>prove(sheet.replace('Positive-AND Gate','mold flash or gate burrs'),'OR'))
  const split=sheet.replace('Positive-AND Gate','Exclusive-\nOR gate')
  assert.throws(()=>prove(split,'OR'))
  assert.equal(prove(split,'XOR').fn.text,'OR gate')
})

test('共享测试图不构成开漏证据，真实开漏声明不可被同页测试图掩盖',()=>{
  const diagram='\nParameter Measurement Information\n3-STATE AND OPEN-DRAIN OUTPUTS'
  assert.equal(prove(sheet+diagram).pins.length,5)
  for(const declaration of ['Open drain','Output type: open-collector','Y is open‑drain','Open-drain output']){
    assert.throws(()=>prove(sheet+'\n'+declaration+diagram))
    assert.equal(evidenceRows([{page:1,text:'DEMO\n'+declaration}],'DEMO').at(-1)?.text,declaration)
  }
  assert.throws(()=>prove(sheet+diagram+'\nDevice description\nOpen drain outputs'))
  assert.throws(()=>prove(sheet.replace('VOH High-level output voltage','')+diagram+'\nVOH'))
})

test('推荐工作条件只在本节有效，不采信绝对最大值、冲突供电或旁路建议',()=>{
  const absolute='Absolute Maximum Ratings\nSupply voltage 1.8 5.5 V'
  assert.throws(()=>prove(sheet.replace('Supply voltage 1.8 5.5 V',absolute)))
  assert.throws(()=>prove(sheet+'\nRecommended Operating Conditions\nSupply voltage 2.5 3.6 V'))
  assert.throws(()=>prove(sheet+'\nA 10 nF bypass capacitor is recommended.'))
  assert.equal(prove(sheet+'\nAbsolute Maximum Ratings\nSupply voltage 0 7 V').voltage.line,12)
})

test('针号按同一张目标封装表核对，拒绝相近代号、拼表和同一针号的矛盾',()=>{
  for(const wrong of ['XABC package','ABC package\nXYZ package','ABC package\nPin Functions\nXYZ package']){
    assert.throws(()=>prove(sheet.replace('ABC package',wrong)))
  }
  assert.throws(()=>prove(sheet.replace('2 GND','1 B signal\n2 GND')))
  assert.throws(()=>prove(sheet.replace('3 B','ABC package\nPin Functions\n3 B')))
  assert.throws(()=>prove(sheet+'\nABC package\nPin Functions\n'+rows.replace('1 A','1 B')))
})

test('同页图示也显示脚号时仍须回指正式表格，不得用图示补齐缺行',()=>{
  const text='Pin Configuration and Functions\nABC package\n5 VCC Power\n'+sheet
  assert.equal(prove(text).pins[4]?.text,'5 VCC signal')
  assert.throws(()=>prove(text.replace('5 VCC signal','')))
})

test('并列封装表核对目标列，缺列后不能将别的封装针号左移',()=>{
  const columns=pins.map((pin,i)=>`${pin} ${pins.length-i} ${i+1} signal`).join('\n')
  const table=sheet.replace('ABC package\nPin Functions\n'+rows,'Pin Functions\nNAME XYZ ABC\n'+columns)
  assert.equal(prove(table).pins[0]?.text,'A 5 1 signal')
  assert.throws(()=>prove(table.replace('XYZ ABC','ABC XYZ')))
  assert.throws(()=>prove(table.replace('A 5 1','A 1')))
  assert.throws(()=>prove(table.replace('XYZ ABC','ABC XYZ').replace(columns,columns.replace(/\d \d/g,s=>s.at(-1)!))))
})

test('分组封装跨行时保留所有数字列和球位列，末行必须与续行所在列对齐',()=>{
  const body=pins.map((pin,i)=>`${pin} ${i+1} ${5-i} ${i+1} B${i+1} C${i+1} I signal`).join('\n')
  const plain='PIN\nI/O DESCRIPTION\nNAME\nDEF,\nGHI,\nABC\nJKL MNO, PQR STU VWX'
  const layout='PIN\n      DEF,                   I/O DESCRIPTION\nNAME  GHI,    JKL   MNO, PQR   STU   VWX\n       ABC'
  const table=sheet.replace('ABC package\nPin Functions\n'+rows,'Pin Functions\n'+plain+'\n'+body)
  for(const doc of [table,table.replace(plain,layout)]){
    assert.equal(prove(doc).pins[0]?.text,'A 1 5 1 B1 C1 I signal')
    assert.throws(()=>prove(doc.replace('B1 C1','C1')))
    assert.throws(()=>prove(doc.replace('1 5 1','5 1 1')))
    assert.throws(()=>locateProof(reading,[{page:1,text:doc}],'STU'))
  }
  assert.throws(()=>prove(table.replace(plain,layout.replace('       ABC','                ABC'))))
})

test('同页不同脚数的分组图示只匹配后续第一张正式表，拒绝跨表借脚',()=>{
  const caption='Figure 2-1. XYZ or ABC or DEF Package,\n5-Pin SOT (Top View)'
  const second='Figure 2-2. GHI or JKL Package,\n6-Pin SON (Top View)\nTable 2-2. Pin Functions\nNO. NAME\n'+rows.replace('5 VCC','5 NC')
  const doc=sheet.replace('ABC package\nPin Functions',caption+'\nTable 2-1. Pin Functions\nNO. NAME').replace(rows,rows+'\n'+second)
  assert.equal(prove(doc).pins[4]?.text,'5 VCC signal')
  assert.throws(()=>prove(doc.replace('5-Pin','6-Pin')))
  assert.throws(()=>prove(doc.replace('5 VCC signal','').replace('5 NC','5 VCC')))
  assert.throws(()=>prove(doc.replace('or ABC','or XABC')))
})

test('旁路建议按单电源与多电源条件分开，不能引用额外并联电容或通用布局例句',()=>{
  const advice='Use a bypass capacitor. For devices with a single\nsupply, 0.1 μF is recommended and if there are multiple VCC terminals then .01 μF or .022 μF is recommended\nfor each terminal. A 0.1 μF\nand 1 μF are commonly used in parallel. The bypass capacitor should be close.'
  const doc=sheet.replace('0.1 µF bypass capacitor',advice)+'\nLayout Guidelines\nFor example, when only two\ninputs of a triple-input NAND gate are used, tie unused inputs low.'
  assert.match(prove(doc).bypass.text,/supply, 0.1/)
  assert.throws(()=>prove(doc.replace('supply, 0.1','supply, 0.2')))
  assert.throws(()=>prove(doc.replace('For example,','This device is a NAND gate.')))
  assert.throws(()=>prove(doc.replace('tie unused inputs low.','use a pull-up. This device is a NAND gate.')))
  assert.throws(()=>prove(sheet.replace('0.1 µF bypass capacitor','A 0.1 μF\nand 1 μF are commonly used in parallel. The bypass capacitor should be close.')))
})

test('review 保留后页推荐值、表头和行号，去除重复上下文，精简后仍可独立定位',()=>{
  const pages=[{page:1,text:'DEMO\n'+('See the logic diagram.\n'.repeat(300))+sheet}]
  const short=evidenceRows(pages,'DEMO','review')
  assert(short.length<30)
  assert.equal(short.at(-1)?.line,314)
  assert.equal(new Set(short.map(x=>x.line)).size,short.length)
  const lines=pages[0].text.split('\n').map(()=> '')
  for(const row of short)lines[row.line-1]=row.text
  assert.deepEqual(prove(lines.join('\n')),prove(pages[0].text))
})
