/** Repeat the same real-model task against three newly created EDA projects. */
import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { Session } from '../src/agent/session.ts';
import { TranscriptStore } from '../src/agent/transcript.ts';
import { resolveProvider } from '../src/agents/key-source.ts';
import { runEdaAgent } from '../src/agents/eda-agent.ts';
import { createRegistry } from '../src/tools/index.ts';
import { coerceNets } from '../src/tools/eda.ts';
import type { PinNet } from '../src/lceda/schematic-netlist.ts';
import { typecGraph as checkTypeCTopology, type Placement } from './typec-topology.ts';

const standardGoal = '设计一块 USB Type-C 5V 取电板，用 2P 接口引出 VBUS 和 GND。' +
  'CC1 与 CC2 保持独立，各用一个 5.1kΩ 电阻下拉到 GND。无需数据和 PD。' +
  '选型优先使用引脚少、槽孔少的受电连接器。可先查已在嘉立创验证的 C456012，再核对实际引脚和封装。' +
  '5.1kΩ 电阻可先查 C269716，核查料号的阻值。输出可用 2.54mm 单排 2 针排针，可先查 C124375 或 C2905434，并核对编辑器中的引脚和封装。地线与其他网络一并布通，本测试工程无需铺铜。' +
  '完成原理图、PCB、官方 DRC，并导出 Gerber、BOM 和贴片坐标。';
const reference = process.argv.includes('--reference-parts');
const goal = reference ? '设计 USB Type-C 5V 取电板，VBUS 与 GND 引到 2P 排针，CC1 和 CC2 各自经过 5.1kΩ 电阻下拉。无需数据、PD 或铺铜。' +
  '这是参考器件用例，请使用 C456012 USB-C 座、两只 C269716 电阻和 C124375 2P 输出。' +
  '这三个料号均已通过嘉立创封装核查。参考原理图布局坐标依次为 (620,500)、(320,650)、(320,300)、(100,500)。' +
  '用官方布线 fine 预设，GND 和其他网络一起布通。若连线验证有差异立即检查，官方 DRC 通过后只导出一次。'
  : standardGoal;
const runId = randomUUID().slice(0, 12);
const directoryArg = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'projects/e2e-typec-agent';
const resumeRoot = process.argv.find(arg => arg.startsWith('--resume-root='))?.slice('--resume-root='.length);
const root = resumeRoot ? resolve(resumeRoot) : resolve(directoryArg, runId);
const registry = createRegistry();
const projects = new Set<string>();
let signature: string | undefined;
let model: ReturnType<typeof resolveProvider> | undefined;

function sessionDesign(session: Session, evidence: ReadonlyMap<string, Placement>) {
  const design = session.state.design as { eda?: {
    projectId?: string;
    intent?: { nets: PinNet[] };
    placed?: Record<string, { componentId: string }>;
  } } | null;
  const placements = Object.values(design?.eda?.placed ?? {}).flatMap(({ componentId }) => {
    const item = evidence.get(componentId);
    return item ? [item] : [];
  });
  return { projectId: design?.eda?.projectId, nets: design?.eda?.intent?.nets ?? [], placements };
}

function placementFrom(tool: string, data: unknown): Placement | undefined {
  if (tool === 'eda_place') return data as Placement;
  if (tool === 'eda_replace') return (data as { placementEvidence?: Placement }).placementEvidence;
}

function remember(projectId: string | undefined, graph: string, n: number) {
  if (!projectId || projects.has(projectId)) throw new Error('第 ' + n + ' 次工程未隔离');
  if (signature !== undefined && signature !== graph) throw new Error('第 ' + n + ' 次电气连接与首轮不同');
  projects.add(projectId);
  signature = graph;
}

function recheckCompleted(directory: string, n: number): boolean {
  if (!resumeRoot || !existsSync(directory)) return false;
  const last = TranscriptStore.list(directory).at(-1);
  if (!last?.ok || last.goal !== goal) throw new Error('第 ' + n + ' 次缺少同一用例的成功记录');
  const { events, badLines } = TranscriptStore.load(last.file);
  if (badLines) throw new Error('第 ' + n + ' 次日志不完整');
  const start = events.find(event => event.ev === 'run.start');
  model ??= resolveProvider();
  if (start?.model !== model.model) throw new Error('续验需要和已有轮次使用同一模型');
  const evidence = new Map<string, Placement>();
  const fab = events.findLast(event => event.ev === 'step' && event.tool === 'eda_fab' && event.ok);
  const bundle = fab?.ev === 'step' ? fab.result as {
    gate?: { ok?: boolean };
    files?: Array<{ kind: string; path: string; bytes: number }>;
  } : undefined;
  if (!bundle?.gate?.ok) throw new Error('第 ' + n + ' 次未取得通过闸门的制造包');
  for (const kind of ['gerber', 'bom', 'pickplace']) {
    const file = bundle.files?.find(item => item.kind === kind);
    if (!file || file.bytes <= 0) throw new Error('第 ' + n + ' 次制造文件缺失：' + kind);
    const local = relative(directory, file.path);
    if (!local || local.startsWith('..') || isAbsolute(local) || statSync(file.path, { throwIfNoEntry: false })?.size !== file.bytes) {
      throw new Error('第 ' + n + ' 次制造文件与日志不符：' + kind);
    }
  }
  for (const entry of events) {
    if (entry.ev !== 'step' || !entry.ok) continue;
    const part = placementFrom(entry.tool, entry.result);
    if (part?.componentId) evidence.set(part.componentId, part);
  }
  const { projectId, nets, placements } = sessionDesign(Session.open(directory), evidence);
  remember(projectId, checkTypeCTopology(nets, placements), n);
  console.log('第 ' + n + ' 次已复核通过', last.file);
  return true;
}

for (let n = 1; n <= 3; n++) {
  const directory = resolve(root, String(n));
  if (recheckCompleted(directory, n)) continue;
  const session = Session.create(directory);
  const setup = await registry.call('eda_project', { fresh: true }, session.context());
  if (!setup.ok) throw new Error('第 ' + n + ' 次独立工程创建失败：' + setup.error.message);
  const identity = setup.data as { projectId?: string; reused?: boolean };
  if (!identity.projectId || identity.reused || projects.has(identity.projectId)) {
    throw new Error('第 ' + n + ' 次工程未隔离');
  }
  session.save();
  model ??= resolveProvider();
  const transcript = new TranscriptStore(directory);
  transcript.start(goal, model.model, directory);
  const placementEvidence = new Map<string, Placement>();
  const currentDesign = () => sessionDesign(session, placementEvidence);
  const quantities = new Map([['C456012', 1], ['C269716', 2], ['C124375', 1]]);
  const completed = new Set<string>();
  const available = () => {
    const { nets, placements } = currentDesign();
    if (placements.length < 4) return ['eda_search', 'eda_check_footprint', 'eda_place', 'eda_inspect'];
    if (nets.length < 4) return ['eda_wiring', 'eda_inspect'];
    if (!completed.has('eda_pcb_sync')) return ['eda_pcb_sync', 'eda_wiring', 'eda_inspect', 'eda_review'];
    if (!completed.has('eda_pcb_outline')) return ['eda_pcb_outline', 'eda_pcb_status'];
    if (!completed.has('eda_pcb_layout')) return ['eda_pcb_layout', 'eda_pcb_status'];
    if (!completed.has('eda_pcb_route')) return ['eda_pcb_route', 'eda_pcb_status', 'eda_pcb_outline'];
    return ['eda_review', 'eda_fab', 'eda_pcb_route', 'eda_pcb_outline', 'eda_pcb_status', 'eda_pcb_layout'];
  };
  const result = await runEdaAgent(model.provider, session, goal, {
    ...(reference ? {
      workflowPrompt: [
        '这是 USB-C 参考器件验收。独立工程已创建，依据工具回执继续。',
        '使用精确 C 码搜索。只放 C456012 一只、C269716 两只和 C124375 一只。一次成功的放置会留在当前图纸。',
        '用实际位号编写完整四网。VBUS_5V 包含 USB VBUS 管脚与 2P 输出 1 脚，GND 包含 USB 地脚、输出 2 脚和两只下拉电阻的 2 脚。',
        'CC1 和 CC2 分别仅连接 USB 的 CC1/CC2 管脚和对应电阻的 1 脚。核对 wiringVerified。',
        '核对电路之后，PCB 同步、画板框、cluster 布局、官方布线、官方 PCB 审查、常规导出。',
        '此参考板可用 1150×1100 mil 板框，cluster gap 120。官方布线传 rulesPreset=fine、skipNets=[]。',
        'DRC 通过且 0 飞线时导出三类制造文件即可结束。如果某步失败，使用返回的差异修正。',
      ].join('\n'),
      toolsForStage: (name: string) => available().includes(name),
      validateAction: (name: string, input: unknown) => {
        if (name === 'eda_wiring') {
          const { placements } = currentDesign();
          try {
            checkTypeCTopology(coerceNets(input), placements);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return message + '。完整四网应分别连接 USB 与 2P 的电源、USB 与 2P 及两只电阻的地、各 CC 与对应下拉电阻。' +
              ' 实际引脚为 ' + placements.map(part => part.designator + ' ' +
                part.pins.map(pin => pin.number + '=' + pin.name).join(',')).join(' / ');
          }
        }
        if (name !== 'eda_place') return;
        const lcsc = String((input as { lcsc?: unknown } | null)?.lcsc ?? '').trim().toUpperCase();
        const allowed = quantities.get(lcsc);
        if (!allowed) return '只能放置 USB-C C456012、5.1kΩ 电阻 C269716 和 2P 排针 C124375。按精确 C 码查找。';
        const { placements } = currentDesign();
        if (placements.filter(part => part.lcsc === lcsc).length >= allowed) {
          return lcsc + ' 已放足，按已放器件的位号和引脚继续。';
        }
      },
    } : {}),
    maxSteps: 55,
    requireVerifiedFab: true,
    useCurrentProject: true,
    onStep: (i, tool, ok) => console.log(n + '/' + i, tool, ok ? '通过' : '失败'),
    onStepRecorded: (i, tool, ok, ms, input, data) => {
      transcript.step(i, tool, input, ok, ms, data);
      if (!ok) return;
      completed.add(tool);
      const part = placementFrom(tool, data);
      if (part) placementEvidence.set(part.componentId, part);
    },
    validateDesign: () => {
      const { nets, placements } = currentDesign();
      try {
        checkTypeCTopology(nets, placements);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
  });
  transcript.end(result.ok, result.summary, result.failedAt);
  session.save();
  if (!result.ok) throw new Error('第 ' + n + ' 次制造验收失败：' + result.summary);
  const { nets, placements } = currentDesign();
  remember(identity.projectId, checkTypeCTopology(nets, placements), n);
  console.log('第 ' + n + ' 次制造验收通过', transcript.path);
}
