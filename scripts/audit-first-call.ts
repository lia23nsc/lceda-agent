/**
 * 审计：每个工具「作为本次运行的第一个调用」时，失败原因是否合理。
 *
 * **为什么要这么测**：跨会话恢复暴露过一个真问题 —— `eda_inspect` 隐式依赖
 * 「同一次运行里前面已经有人激活过图页」，单独调必挂。
 * 这类「依赖前序副作用」的坑，只有在**全新进程、直接调这一个工具**时才会暴露，
 * 正常流程（project → place → wiring → …）里永远看不到。
 *
 * 判据分两类：
 *   · **合理失败**：缺业务数据（没放器件就连线、没同步就布线）——
 *     这本来就该失败，只要提示清楚就行。
 *   · **不合理失败**：缺的是「自己就能准备好的状态」（图页没激活、会话没握手）——
 *     这种必须自己处理掉。
 */

import { Session } from '../src/agent/session.ts';
import { createRegistry } from '../src/tools/index.ts';

const SID = process.env.EDA_SESSION ?? '61a50205-3315-453c-a358-dc8ebf6868e2';
/** 用一个已完成过完整流程的真实工程，里面有 projectId / pageUuid / boardName */
const PROJECT = process.env.PROJECT ?? 'projects/resume-e2e';

/** 缺业务数据 → 合理失败；缺激活/握手状态 → 工具自己该修 */
const SELF_FIXABLE = [
  /openDocument/i,
  /激活目标图页/,
  /没有可用的\s*Board/i,
  /PCB\s*未就绪/,
  /session .* does not exist/i,
  /文档未就绪/,
];

type Probe = { tool: string; input: unknown; note?: string };

/** 每个工具用「最小合理入参」探一次。给空参数是为了测它的第一道防线。 */
const PROBES: Probe[] = [
  { tool: 'eda_inspect', input: {} },
  { tool: 'eda_pcb_status', input: {} },
  { tool: 'eda_review', input: { scope: 'all' } },
  { tool: 'eda_check', input: {} },
  { tool: 'eda_snapshot', input: { path: 'build/probe.png' } },
  { tool: 'eda_wiring', input: { nets: [{ name: 'PROBE', pins: ['U1.1', 'C1.1'] }] }, note: '缺器件属合理失败' },
  { tool: 'eda_place', input: { lcsc: 'C9900014224', x: 900, y: 300 } },
  { tool: 'eda_pcb_sync', input: {} },
  { tool: 'eda_pcb_layout', input: { engine: 'cluster' } },
  { tool: 'eda_pcb_outline', input: { width: 800, height: 600 } },
  { tool: 'eda_pcb_route', input: { layers: [1, 2] } },
  { tool: 'eda_pcb_pour', input: { nets: ['GND'] } },
  { tool: 'eda_pcb_silkscreen', input: { title: 'PROBE' } },
  { tool: 'eda_pcb_fix_pads', input: { dryRun: true } },
  { tool: 'eda_fab', input: {} },
  { tool: 'eda_find_substitute', input: { lcsc: 'C9900014224' } },
  { tool: 'eda_check_footprint', input: { lcscs: ['C9900014224'] } },
  { tool: 'eda_search', input: { keyword: 'LDO 3.3V' } },
  { tool: 'eda_remove', input: { designators: ['ZZZ_NOT_EXIST'] } },
  { tool: 'eda_replace', input: { designator: 'ZZZ', newLcsc: 'C9900014224' } },
];

async function main(): Promise<void> {
  const out: string[] = [];
  let bad = 0;

  for (const p of PROBES) {
    // **用「已有工程 + 新进程」来测**，这才是真实场景（跨会话恢复、单独调工具）。
    // 用空工程测只会得到「没有上下文」这种合理失败，测不出隐式前提问题。
    const sess = Session.openOrCreate(PROJECT);
    const design = (sess.state.design as Record<string, unknown> | null) ?? {};
    if (!(design as { eda?: unknown }).eda) {
      sess.state.design = { ...design, eda: { sessionId: SID } };
    }
    const reg = createRegistry();
    let line: string;
    try {
      const r = await reg.call(p.tool, p.input, sess.context());
      if (r.ok) {
        line = `✔ ${p.tool.padEnd(20)} 成功（不依赖前序状态）`;
      } else {
        const msg = `${r.error?.code ?? ''} ${r.error?.message ?? ''}`;
        const selfFixable = SELF_FIXABLE.some((re) => re.test(msg));
        if (selfFixable) {
          bad++;
          line = `✘ ${p.tool.padEnd(20)} **不该失败**：${r.error?.code} — ${String(r.error?.message).slice(0, 90)}`;
        } else {
          line = `· ${p.tool.padEnd(20)} 合理失败：${r.error?.code} — ${String(r.error?.message).slice(0, 70)}`;
        }
      }
    } catch (err) {
      line = `✘ ${p.tool.padEnd(20)} 抛异常：${String((err as Error).message).slice(0, 90)}`;
      bad++;
    }
    out.push(line);
    console.log(line);
  }

  console.log('');
  console.log(bad === 0 ? '=== 全部通过：没有工具依赖前序副作用 ===' : `=== 有 ${bad} 个工具依赖前序状态 ===`);
  process.exitCode = bad === 0 ? 0 : 1;
}

await main();