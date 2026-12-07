/**
 * A 路径端到端 demo（底层 workflow 函数演示）：挑一个已就绪的 session（没有就新建），
 * 建板 → 搜器件 → 放元件 → 读引脚 → 画线 → 回读验证。
 */
import { listSessions, openProject, invoke, type CliEnvelope } from '../src/lceda/cli.ts';
import {
  ensureProject, ensureBoard, searchDevice, activatePage,
  placeComponent, getPinGeometry, drawWire, listWires, listComponents,
  type LcedaContext,
} from '../src/lceda/workflow.ts';

const CLI = 'E:/lcEDA/lceda-pro/lceda-pro.exe';

async function readyState(sid: string): Promise<string> {
  const env = await invoke<string>(sid, 'return await eda.dmt_Project.getReadyState();', { cliPath: CLI });
  return env.ok ? String(env.value) : '?';
}

async function pickSession(): Promise<string> {
  const list = await listSessions({ cliPath: CLI });
  const sessions = ((list.value as Array<{ sessionId: string; status: string }>) ?? []).filter(
    (s) => s.status === 'alive',
  );
  for (const s of sessions) {
    if ((await readyState(s.sessionId)) === 'ready') {
      console.log('复用已就绪 session:', s.sessionId.slice(0, 8));
      return s.sessionId;
    }
  }
  const opened = await openProject('', { cliPath: CLI });
  if (!opened.sessionId) throw new Error('无法创建 session');
  console.log('新建 session:', opened.sessionId.slice(0, 8));
  return opened.sessionId;
}

async function main(): Promise<void> {
  const sid = await pickSession();

  // 工程：已就绪就复用，否则尝试创建
  const proj = await ensureProject(sid, 'wish-a-demo', { cliPath: CLI, reuse: true });
  console.log('工程:', proj.projectId.slice(0, 12) + '…', proj.reused ? '(复用)' : '(新建)', '| state', proj.state);

  const board = await ensureBoard({ sessionId: sid, projectId: proj.projectId, cliPath: CLI }, 'BoardA');
  console.log('板/图:', board.boardName, '|', board.schematicName, '/', board.pageName, board.created ? '(新建)' : '(复用)');

  const ctx: LcedaContext = {
    sessionId: sid, projectId: proj.projectId,
    schematicName: board.schematicName, pageName: board.pageName, cliPath: CLI,
  };

  const hits = await searchDevice({ sessionId: sid, cliPath: CLI }, 'ME6211');
  const dev = hits[0];
  if (!dev) throw new Error('库搜索无结果');
  console.log('器件:', dev.name, '| LCSC', dev.supplierId ?? '-');

  await activatePage({ sessionId: sid, cliPath: CLI }, board.pageUuid);
  const placed = await placeComponent({ sessionId: sid, cliPath: CLI }, dev, 200, 100);
  console.log('放置:', placed.componentId || '(空)');

  const pins = await getPinGeometry(ctx, placed.componentId);
  console.log('引脚:', pins.map((p) => `${p.pinNumber}:${p.pinName}@(${p.x},${p.y})`).join(' '));

  const vin = pins.find((p) => /VIN/i.test(p.pinName));
  if (vin) {
    const w = await drawWire(ctx, [[vin.x, vin.y], [vin.x - 30, vin.y], [vin.x - 30, vin.y + 50]], 'VIN_5V');
    console.log('导线:', w.wireId || '(空)', '| 网络', w.net ?? '-');
  }

  const comps = await listComponents({ sessionId: sid, cliPath: CLI });
  const wires = await listWires({ sessionId: sid, cliPath: CLI });
  console.log('页面元件:', comps.length, '| 导线:', wires.map((w) => w.net).join(', ') || '(无)');
}

main().catch((e) => { console.error('✘', (e as Error).message); process.exit(1); });
