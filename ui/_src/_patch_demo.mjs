/* 一次性补丁：给 demo.json 追加 v2 字段（保留原有排版，只插入新块） */
import fs from 'node:fs';

const demoPath = 'examples/report-data/demo.json';
let txt = fs.readFileSync(demoPath, 'utf8');
const shots = JSON.parse(fs.readFileSync('ui/_src/_shots.json', 'utf8'));

if (txt.includes('"review": {')) throw new Error('demo.json 已有 review 字段，别重复追加');

const metaAnchor = '"seed": 42,\n    "reproduce":';
if (!txt.includes(metaAnchor)) throw new Error('meta 锚点没找到');
txt = txt.replace(metaAnchor, '"seed": 42,\n    "schema": "wish-report/v2",\n    "source": "a-path",\n    "reproduce":');

const MF = {
  area: 'pcb',
  code: 'PCB_COMPONENTS_NOT_PLACED',
  message: '原理图 3 个器件里只有 U1 放置到了 PCB，R1 / D1 尚未放置；飞线 0 条说明网络也没有同步过来，PCB 上的连接关系还是空的',
  fixHint: '把 R1、D1 从原理图同步到 PCB，再重跑 eda_pcb_status 与 eda_review；同步完成前不要出 Gerber 下单'
};

const review = {
  verdict: 'warn',
  mustFix: [MF],
  blocked: [{
    area: 'pcb',
    code: 'PCB_NO_OUTLINE',
    message: 'PCB 没有板框，Gerber 缺外形层，无法下单',
    reason: '当前客户端版本板框 API 不可用（createPolygon 返回 undefined、Polyline.create 抛内部错误）。这是环境限制，重画原理图不会有帮助——请如实告知用户需要在编辑器里手动画板框。'
  }],
  schematic: {
    components: 3,
    nets: 3,
    pins: 9,
    erc: { errors: 0, warnings: 0, issues: [] },
    singlePinNets: []
  },
  pcbDrc: {
    errors: 0,
    warnings: 1,
    issues: [{ code: MF.code, severity: 'warning', message: MF.message, fixHint: MF.fixHint }],
    skipped: ['板边间距（没有板框）', '走线间距与线宽（还没有布线）']
  },
  dfm: {
    checked: ['layerCount'],
    skipped: ['boardThickness（缺输入数据）', 'outerCopper（缺输入数据）'],
    issues: []
  },
  notes: [
    'DRC 阈值：间距 0.15mm / 边距 0.3mm / 线宽 0.1mm',
    'A 路径实跑读数取自编辑器当前状态，与概览里的 B 路径合成报告不是同一次运行，器件数不能跨块相加'
  ]
};

const pcb = {
  name: 'PCB1',
  components: 1,
  designators: ['U1'],
  pads: 5,
  outlineCount: 0,
  ratlines: 0,
  hasOutline: false,
  warnings: ['没有板框']
};

const shotList = [
  { kind: 'schematic', path: 'build/schematic.png', bytes: shots.schematic.bytes, dataUri: shots.schematic.uri },
  { kind: 'pcb', path: 'build/pcb.png', bytes: shots.pcb.bytes, dataUri: shots.pcb.uri }
];

const ind = (o) => JSON.stringify(o, null, 2).split('\n').join('\n  ');
const block = ',\n  "review": ' + ind(review) +
  ',\n  "pcb": ' + ind(pcb) +
  ',\n  "shots": ' + ind(shotList) + '\n}\n';

const tail = '\n  ]\n}\n';
if (!txt.endsWith(tail)) throw new Error('文件尾部不是预期的 ]\\n}');
txt = txt.slice(0, -tail.length) + '\n  ]' + block;

const parsed = JSON.parse(txt);
if (parsed.review.pcbDrc.issues[0].code !== parsed.review.mustFix[0].code) throw new Error('mustFix 与 pcbDrc.issues 不一致');
if (parsed.shots.length !== shotList.length) throw new Error('shots 数量不对');
fs.writeFileSync(demoPath, txt, 'utf8');
console.log('patched', demoPath, 'keys =', Object.keys(parsed).join(', '));
console.log('bytes', Buffer.byteLength(txt));