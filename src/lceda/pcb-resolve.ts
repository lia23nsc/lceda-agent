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

/** 可直接嵌进 invoke 代码里的 JS 片段，产出变量 `pickedBoard` */
export const PCB_PICK_JS = `
  const __boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
  let pickedBoard = null;
  // 1) 优先：有 schematic + pcb
  for (const b of (__boards || [])) {
    if (b && b.pcb && b.schematic) { pickedBoard = b; break; }
  }
  // 2) 退回：有 pcb 的板里，取元件最多的（避开后建的空板）
  if (!pickedBoard) {
    let bestCount = -1;
    for (const b of (__boards || [])) {
      if (!b || !b.pcb) continue;
      let n = 0;
      try {
        await eda.dmt_EditorControl.openDocument(b.pcb.uuid);
        await eda.dmt_EditorControl.waitForDocumentReady(b.pcb.uuid, 15000);
        const cs = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
        n = cs.length;
      } catch (e) {}
      if (n > bestCount) { bestCount = n; pickedBoard = b; }
    }
  }
`;

/** 在 Node 侧解析当前 PCB 的 uuid（供需要先知道 uuid 的场景用） */
export const PCB_PICK_RETURN_JS = `
  return pickedBoard && pickedBoard.pcb
    ? { pcbUuid: String(pickedBoard.pcb.uuid), pcbName: String(pickedBoard.pcb.name || 'PCB'), boardName: String(pickedBoard.name || '') }
    : { pcbUuid: undefined, pcbName: '', boardName: '' };
`;