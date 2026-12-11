/**
 * PCB 选择：全项目统一的一处逻辑。
 *
 * **为什么必须统一**：工程里经常存在**多个 `PCB1`**——
 * `createBoard` 每次调用都可能新建一块，而有些板没有关联原理图。
 *
 * 实测事故：`eda_pcb_outline` 用「有 schematic + pcb」选板（把板框画在 A 板），
 * 而 `eda_review` 用「任意有 pcb」选板（读的是 B 板）——
 * 于是「板框画了但审查读不到」，`autoRouting` 也在没有板框的 B 板上布不通任何网络。
 *
 * 统一规则（从优到劣）：
 *  1. 同时有 `schematic` 和 `pcb` 的板（`createBoard(schematic)` 的产物，是最完整的那块）
 *  2. 有 `pcb` 且元件最多的板
 *  3. 有 `pcb` 的任意板
 */

/** 一块板的摘要（编辑器端 getAllBoardsInfo 的返回里我们关心的字段） */
export type BoardInfo = {
  name?: string;
  schematic?: { uuid?: string; name?: string; page?: Array<{ uuid?: string; name?: string }> };
  pcb?: { uuid?: string; name?: string };
};

/** Node 侧判定结果 */
export type PickedBoard =
  | { ok: true; board: BoardInfo; reason: 'schematic-match' | 'linked' | 'pcb-only' }
  | { ok: false; reason: 'no-board' };

/**
 * 从板的列表里选出「当前上下文对应的那块 PCB」。纯函数，可单测。
 *
 * **为什么要在 Node 侧判**：这个项目里有 11 处各自写了一遍选板逻辑，
 * 写法都是「取第一块同时有原理图和 PCB 的板」，没有一处对照当前原理图。
 * 一个工程里有多块板时，就会选到别的板的 PCB，把旧器件一起带进来——
 * 实测现象是原理图只放了 2~3 个器件，同步后 PCB 上有 6 个。
 *
 * 规则（从优到劣）：
 *   1. 板的原理图 **就是当前上下文的原理图**（按 uuid，其次按名字）
 *   2. 同时有原理图和 PCB 的板
 *   3. 只有 PCB 的板
 *
 * @param wantSch   当前上下文的原理图 uuid（没有就传 undefined）
 * @param wantName  当前上下文的原理图名字（uuid 对不上时的备用判据）
 */
export function pickBoard(boards: BoardInfo[], wantSch?: string, wantName?: string): PickedBoard {
  const list = Array.isArray(boards) ? boards.filter((b) => b && b.pcb && b.pcb.uuid) : [];
  if (list.length === 0) return { ok: false, reason: 'no-board' };

  const want = (wantSch ?? '').trim();
  const name = (wantName ?? '').trim();

  // 1) 原理图对得上的那块
  if (want || name) {
    const byUuid = want ? list.find((b) => String(b.schematic?.uuid ?? '') === want) : undefined;
    if (byUuid) return { ok: true, board: byUuid, reason: 'schematic-match' };
    const byName = name ? list.find((b) => String(b.schematic?.name ?? '') === name) : undefined;
    if (byName) return { ok: true, board: byName, reason: 'schematic-match' };
  }

  // 2) 同时有原理图和 PCB
  const linked = list.find((b) => b.schematic && b.schematic.uuid);
  if (linked) return { ok: true, board: linked, reason: 'linked' };

  // 3) 只有 PCB
  return { ok: true, board: list[0]!, reason: 'pcb-only' };
}

/** 在编辑器里只做一件事：把板列表取回来。判定在 Node 侧的 pickBoard 里。 */
export const BOARD_LIST_JS = `
  const __boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
  return (__boards || []).map(b => ({
    name: b && b.name,
    schematic: b && b.schematic ? { uuid: b.schematic.uuid, name: b.schematic.name, page: b.schematic.page } : undefined,
    pcb: b && b.pcb ? { uuid: b.pcb.uuid, name: b.pcb.name } : undefined,
  }));
`;

/** 可直接嵌进 invoke 代码里的 JS 片段，产出变量 `pickedBoard`。
 *  用法：先在 Node 侧调 pickBoard 得到目标 PCB 的 uuid，再把它填进 WANT_PCB。
 *  这样所有工具的选板规则都来自同一个函数。 */
export function pcbPickJs(wantPcbUuid: string): string {
  return `
  const __boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
  const __want = ${JSON.stringify(String(wantPcbUuid ?? ''))};
  let pickedBoard = null;
  for (const b of (__boards || [])) {
    if (b && b.pcb && String(b.pcb.uuid) === __want) { pickedBoard = b; break; }
  }
  if (!pickedBoard) {
    for (const b of (__boards || [])) {
      if (b && b.pcb && b.schematic) { pickedBoard = b; break; }
    }
  }
`;
}

/** 旧接口，保留给还没迁移的调用方：行为等同 wantPcb 为空时的 pcbPickJs */
export const PCB_PICK_JS = pcbPickJs('');

/** 在 Node 侧解析当前 PCB 的 uuid（供需要先知道 uuid 的场景用） */
export const PCB_PICK_RETURN_JS = `
  return pickedBoard && pickedBoard.pcb
    ? { pcbUuid: String(pickedBoard.pcb.uuid), pcbName: String(pickedBoard.pcb.name || 'PCB'), boardName: String(pickedBoard.name || '') }
    : { pcbUuid: undefined, pcbName: '', boardName: '' };
`;