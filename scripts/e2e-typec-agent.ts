import { verifyProfile } from '../src/agents/typec-input.ts';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resumePlacement } from '../src/agents/typec-reference.ts';
import { AUTO_ID, replaySelection } from '../src/design/recipes/typec-selection.ts';
/** Repeat the same real-model task against three newly created EDA projects. */
import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { invoke, runCli } from '../src/lceda/cli.ts';
import { Session } from '../src/agent/session.ts';
import { TranscriptStore } from '../src/agent/transcript.ts';
import { acceptanceModelId, resolveProvider } from '../src/agents/key-source.ts';
import { runEdaAgent } from '../src/agents/eda-agent.ts';
import {
  RULE_ID, runTypecReference,
  verifyReferenceRound,
  type ReferenceRoundEvidence,
} from '../src/agents/typec-reference.ts';
import { createRegistry } from '../src/tools/index.ts';
import type { PinNet } from '../src/lceda/schematic-netlist.ts';
import { capacitorDistances, checkRegulator, checkFilter, checkIndicator, typecGraph as checkTypeCTopology, type Placement } from './typec-topology.ts';

const standardGoal = '设计一块 USB Type-C 5V 取电板，用 2P 接口引出 VBUS 和 GND。' +
  'CC1 与 CC2 保持独立，各用一个 5.1kΩ 电阻下拉到 GND。无需数据和 PD。' +
  '选型优先使用引脚少、槽孔少的受电连接器。可先查已在嘉立创验证的 C456012，再核对实际引脚和封装。' +
  '5.1kΩ 电阻可先查 C269716，核查料号的阻值。输出可用 2.54mm 单排 2 针排针，可先查 C124375 或 C2905434，并核对编辑器中的引脚和封装。地线与其他网络一并布通，本测试工程无需铺铜。' +
  '完成原理图、PCB、官方 DRC，并导出 Gerber、BOM 和贴片坐标。';
const dual=process.argv.includes('--dual');
const regulated = dual || process.argv.includes('--ldo');
const indicator = process.argv.includes('--indicator');
const filterCap = process.argv.includes('--filter-cap');
if ((indicator || filterCap || regulated) && !process.argv.includes('--natural')) throw Error('Optional components require --natural');
const naturalGoal = '设计一块 USB-C 5V 取电板，'+(indicator?'增加一个电源指示灯，':'')+
  (filterCap?'增加一个滤波电容，':'')+(regulated?'3.3V 稳压输出，负载 50mA，':'')+(dual?'另加5V输出负载30mA，':'')+'2P 排针输出，无需数据和 PD。';
const natural = process.argv.includes('--natural');
const interrupt = process.argv.includes('--interrupt-placement');
if (interrupt && natural) throw Error('Run recovery separately');
const auto = interrupt || natural || process.argv.includes('--auto-parts');
if (auto && process.argv.includes('--reference-parts')) throw new Error('Conflicting selection modes');
const reference = auto || process.argv.includes('--reference-parts');
const goal = auto ? 'USB-C 5V, dual 5.1k pull-down, 2-pin header' : reference ? '设计 USB Type-C 5V 取电板，VBUS 与 GND 引到 2P 排针，CC1 和 CC2 各自经过 5.1kΩ 电阻下拉。无需数据、PD 或铺铜。' +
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
const deterministic = auto || process.argv.includes('--deterministic');
if (deterministic && !reference) throw new Error('--deterministic requires --reference-parts');
const model = deterministic ? null : resolveProvider();
const modelId = model ? acceptanceModelId(model) : auto ? AUTO_ID : RULE_ID;

// Only close windows created by this batch, never resumed sessions.
async function closeVerifiedWindow(dir: string, projectId: string) {
  const snapshot = JSON.parse(readFileSync(resolve(dir, '.wish/session.json'), 'utf8'));
  const id = snapshot.design.workflow.project.sessionId;
  const active = await invoke<string>(id,
    'const p = await eda.dmt_Project.getCurrentProjectInfo(); return p?.uuid || p?.projectUuid;');
  if (!active.ok || active.value !== projectId) throw new Error('active project changed');
  const closed = await runCli<{status: string}>(['session', 'close', '--session', id, '--destroy', 'true'], { retries: 1 });
  if (!closed.ok || closed.value?.status !== 'closed') throw new Error('session close failed');
}

async function runReferenceBatch(): Promise<void> {
  if (natural && process.argv.includes('--deterministic')) throw Error('Natural mode requires model extraction');
  if ((natural || interrupt) && resumeRoot) throw Error('Natural acceptance requires fresh projects');
  const directories = ((natural || interrupt) ? [1] : [1,2,3]).map((n) => resolve(root, String(n)));
  if (resumeRoot) {
    let gap = false;
    for (const directory of directories) {
      if (!existsSync(directory)) {
        gap = true;
      } else if (gap) {
        throw new Error('续验批次出现空洞：已有较后的轮次，但前面轮次目录缺失');
      }
    }
  } else if (directories.some((directory) => existsSync(directory))) {
    throw new Error('批次目录已存在；续验必须显式提供 --resume-root=<批次绝对路径>');
  }

  const taskIds = new Set<string>();
  const projectIds = new Set<string>();
  let graph: string | undefined;
  let roleParts: string | undefined;

  for (let n = 1; n <= directories.length; n++) {
    const directory = directories[n - 1]!;
    let evidence: ReferenceRoundEvidence;
    if (existsSync(directory)) {
      const checked = await verifyReferenceRound({ dir: directory, modelId });
      if (!checked.ok) throw new Error(`第 ${n} 次续验失败：${checked.error.message}`);
      evidence = checked.value;
      console.log(`第 ${n} 次已复核通过`, evidence.transcriptPath);
    } else {
      try {
        if (interrupt) {
          const child = spawnSync(process.execPath,[fileURLToPath(new URL('./interrupt-placement.ts',import.meta.url)),directory],
            {stdio:'inherit',windowsHide:true});
          if (child.status !== 75) throw Error('Missing injected interruption');
          console.log('PLACE receipt persisted, child exited 75',directory);
        }
        const result = interrupt ? await resumePlacement(directory) : await runTypecReference({
          dir: directory,
          goal: natural ? naturalGoal : undefined,
          provider: model?.provider ?? null,
          modelId,
          taskId: randomUUID(),
        });
        if (!result.ok) throw new Error(`第 ${n} 次参考工作流失败：${result.summary}`);
        const checked = await verifyReferenceRound({ dir: directory, modelId });
        if (!checked.ok) throw new Error(`第 ${n} 次独立复核失败：${checked.error.message}`);
        evidence = checked.value;
        if (natural) {
          const data = JSON.parse(readFileSync(resolve(directory,'requirements.json'),'utf8'));
          verifyProfile(data,acceptanceModelId(resolveProvider()),
            process.env.WISH_TOOL_MODE?.trim().toLowerCase() || 'native',naturalGoal);
          console.log(data.model,data.stats,data.ms);
        }
      } finally {
        const path = resolve(directory, '.wish/session.json');
        if (existsSync(path)) {
          const project = JSON.parse(readFileSync(path, 'utf8')).design?.workflow?.project;
          if (project?.projectId && project.sessionId) {
            await closeVerifiedWindow(directory, project.projectId);
          }
        }
      }
      console.log(`第 ${n} 次参考工作流通过`, evidence.transcriptPath);
    }

    if (taskIds.has(evidence.taskId)) throw new Error(`第 ${n} 次任务 ID 重复`);
    if (projectIds.has(evidence.projectId)) throw new Error(`第 ${n} 次工程 UUID 重复`);
    taskIds.add(evidence.taskId);
    projectIds.add(evidence.projectId);

    if (regulated) {
      checkRegulator(evidence.nets,evidence.placements,indicator,dual);
      const layout=TranscriptStore.load(evidence.transcriptPath).events.find(e=>e.ev==='step' && e.tool==='eda_pcb_layout');
      if (layout?.ev!=='step') throw Error('Missing PCB layout');
      const {placed}=layout.result as {placed:Parameters<typeof capacitorDistances>[0]};
      console.warn('请复核电容与 U1 的实际回路。器件原点距离（mm）',capacitorDistances(placed));
    }
    else if (filterCap) checkFilter(evidence.nets,evidence.placements,indicator);
    if (indicator) checkIndicator(evidence.nets,evidence.placements,filterCap,regulated,dual);
    const topology = checkTypeCTopology(evidence.nets, evidence.placements,
      auto ? replaySelection(directory,indicator,filterCap,regulated,dual).output : undefined,regulated);
    const currentGraph = auto ? topology.replace(/:C[0-9]+[.]/g, '.') : topology;
    const currentParts = evidence.placements
      .map((part) => `${part.role}:${part.lcsc}`)
      .sort()
      .join('|');
    if (graph !== undefined && graph !== currentGraph) {
      throw new Error(`第 ${n} 次电气拓扑与首轮不同`);
    }
    if (!auto && roleParts !== undefined && roleParts !== currentParts) {
      throw new Error(`第 ${n} 次参考器件角色或料号与首轮不同`);
    }
    graph = currentGraph;
    roleParts = currentParts;
  }
  console.log(directories.length+' 轮参考批次通过：工程身份、目标、拓扑和文件摘要复核通过');
}

if (reference) {
  await runReferenceBatch();
} else {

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

  if (start?.model !== modelId) throw new Error('续验需要相同的接口、模型和工具模式，旧版日志缺少标识时请新建批次');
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

  const transcript = new TranscriptStore(directory);
  transcript.start(goal, modelId, directory);
  const placementEvidence = new Map<string, Placement>();
  const currentDesign = () => sessionDesign(session, placementEvidence);
  const result = await runEdaAgent(model!.provider, session, goal, {
    maxSteps: 55,
    requireVerifiedFab: true,
    useCurrentProject: true,
    onStep: (i, tool, ok) => console.log(n + '/' + i, tool, ok ? '通过' : '失败'),
    onStepRecorded: (i, tool, ok, ms, input, data) => {
      transcript.step(i, tool, input, ok, ms, data);
      if (!ok) return;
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
}
