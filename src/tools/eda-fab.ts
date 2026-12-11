/**
 * fab 导出：把 PCB 导出成可下单的制造文件。
 *
 * 全走官方 `pcb_ManufactureData` API（不自造格式），三类文件：
 *  · Gerber（`getGerberFile`）—— 制版，含板框/钻孔
 *  · BOM（`getBomFile`）—— 物料清单
 *  · PickAndPlace（`getPickAndPlaceFile`）—— 贴片坐标
 *
 * 实测要点（都是踩出来的）：
 *  1. 需要先 `openDocument(pcbUuid)` 激活 PCB，否则行为不可靠；
 *  2. 返回的是 **File 对象**（不可枚举，只能读 `.size`/`.name`），
 *     用 `sys_FileSystem.saveFileToFileSystem(绝对路径, file)` 直接落盘，不必走 Base64；
 *  3. **BOM 的 fileName 不能再带扩展名** —— 传 `bom.xlsx` 会得到 `bom.xlsx.xlsx`；
 *  4. PnP 的 csv 实际是 **UTF-16LE + TAB 分隔**（`fffe` BOM 魔数），别当普通 UTF-8 CSV 解析；
 *  5. 空 PCB 也能导出（Gerber 只有板框/钻孔），所以"导出成功"不等于"板子有内容"——
 *     必须同时报告 PCB 上的元件数与板框状态，避免假成功。
 */

import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, existsSync, statSync } from 'node:fs';
import type { ToolContext, ToolResult } from '../agent/types.ts';
import { invoke, locateCli } from '../lceda/cli.ts';
import { activatePage } from '../lceda/workflow.ts';
import type { LcedaContext } from '../lceda/workflow.ts';

type EdaState = {
  sessionId?: string;
  projectId?: string;
  schematicName?: string;
  pageName?: string;
  pageUuid?: string;
  boardName?: string;
};

function edaState(ctx: ToolContext): EdaState {
  const d = (ctx.session.state.design as { eda?: EdaState } | null) ?? {};
  return d.eda ?? {};
}

function cliPath(): string {
  const found = locateCli();
  if (!found.path) throw new Error(found.error ?? '找不到嘉立创EDA CLI');
  return found.path;
}

/** 把 JS 字符串安全嵌入（路径里的反斜杠/引号） */
function q(s: string): string {
  return JSON.stringify(s);
}

export type FabFormat = 'gerber' | 'bom' | 'pickplace' | 'netlist';

export type FabFile = {
  kind: FabFormat;
  path: string;
  bytes: number;
  /** API 返回的原始文件名（可能带真实扩展名） */
  apiName: string;
  note?: string;
};

export type FabResult = {
  pcbName: string;
  outDir: string;
  files: FabFile[];
  /** PCB 实际内容摘要 —— 用来识别"导出成功但空板" */
  pcbContent: { components: number; hasOutline: boolean };
  warnings: string[];
};

/**
 * 导出制造文件。
 *
 * @param input.formats 要导出的类型，默认 gerber + bom + pickplace
 * @param input.outDir  相对工程目录的输出目录，默认 build/fab
 */
export async function edaFab(
  input: { formats?: FabFormat[]; outDir?: string; force?: boolean },
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    const st = edaState(ctx);
    if (!st.sessionId) {
      return { ok: false, error: { code: 'NO_CONTEXT', message: '还没有工程上下文，先调用 eda_project' } };
    }
    const cli = cliPath();
    const sessionId = st.sessionId;

    // ======================= 制造闸门 =======================
    //
    // **导出制造文件前，官方 DRC 必须通过、飞线必须为 0。**
    //
    // 在此之前 eda_fab 没有任何检查：一块「9 个未连接 + 网表不一致」的板子
    // 可以直接导出 Gerber 交付。项目原则是「宁可如实失败」，但它只到 review 为止，
    // 没有延伸到交付。闸门放在代码里，不靠提示词——
    // 项目自己的记录证明过：playbook 写了「别原样重试」，模型照样重试。
    //
    // 判据全部用官方 API。官方 DRC 不可用时**拒绝**而不是放行：
    // 「检查不了」不等于「没问题」。
    const { judgeGate, GATE_COLLECT_JS, GATE_NETLIST_JS } = await import('../lceda/fab-gate.ts');
    const collected = await invoke<Record<string, unknown>>(sessionId, GATE_COLLECT_JS, {
      cliPath: cli,
      timeoutMs: 120_000,
    }).catch(() => null);
    // 原理图网表单独采一次：导网表要先激活原理图页，和 PCB 采集放在同一段脚本里
    // 会来回切换文档，每次都要等就绪，实测拖到超时。
    const netlist = await invoke<{ nets: string[] | null }>(sessionId, GATE_NETLIST_JS, {
      cliPath: cli,
      timeoutMs: 120_000,
    }).catch(() => null);
    // 对照的是调用方在 eda_wiring 里声明的网络。
    const declaredNets = (
      ((ctx.session.state.design as { eda?: { intent?: { nets?: Array<{ name?: string }> } } } | null)?.eda?.intent?.nets ?? [])
        .map((n) => String(n?.name ?? ''))
        .filter(Boolean)
    );
    const gate = judgeGate({      pcbFound: Boolean(collected?.value?.pcbFound),
      drcAvailable: Boolean(collected?.value?.drcAvailable),
      drcPassed: (collected?.value?.drcPassed as boolean | null | undefined) ?? null,
      violations: (collected?.value?.violations as Array<{ errorType?: string; obj1Type?: string; obj2Type?: string }>) ?? [],
      ratlines: (collected?.value?.ratlines as number | null | undefined) ?? null,
      ratlineNets: (collected?.value?.ratlineNets as string[] | undefined) ?? [],
      schematicNets: netlist?.value?.nets ?? null,
      declaredNets,
    });

    if (!gate.ok) {
      // force=true 才允许强行导出，且结果里永久带上「未经验证」标记。
      // 默认不走这条路：Agent 没有理由绕过制造检查。
      if (input.force !== true) {
        return {
          ok: false,
          error: {
            code: 'FAB_GATE_BLOCKED',
            message: gate.summary,
            fixHint: gate.issues.map((i) => i.fixHint).join('；'),
          },
          data: { gate: { ok: false, issues: gate.issues } },
        } as ToolResult;
      }
    }

    const formats = input.formats?.length ? input.formats : (['gerber', 'bom', 'pickplace'] as FabFormat[]);

    // 输出目录：必须是绝对路径，编辑器要直接写磁盘
    const relDir = input.outDir ?? 'build/fab';
    const absDir = resolve(ctx.session.state.projectDir, relDir);
    mkdirSync(absDir, { recursive: true });
    // 编辑器用 URI 风格路径，统一成 / 分隔
    const dirUri = absDir.replace(/\\/g, '/');

    // 1) 找 PCB 并激活
    const prep = await invoke<{
      pcbName?: string;
      pcbUuid?: string;
      components?: number;
      hasOutline?: boolean;
      error?: string;
    }>(sessionId, `
      const pcbs = await eda.dmt_Pcb.getAllPcbsInfo().catch(() => []);
      if (!pcbs || pcbs.length === 0) return { error: '工程里没有 PCB 文档' };

      // 选 PCB 不能取"最后一个"：实测工程里会有多个 PCB1，后建的往往是空的，
      // 导出就得到"PCB 上没有元件"的空板。改为优先选"与 Board 关联且元件最多"的那个。
      const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
      const linked = new Set((boards || []).filter(b => b.schematic && b.pcb).map(b => String(b.pcb.uuid)));

      let pcb = null;
      let bestScore = -1;
      for (let i = 0; i < pcbs.length; i++) {
        const p = pcbs[i];
        try {
          await eda.dmt_EditorControl.openDocument(p.uuid);
          await eda.dmt_EditorControl.waitForDocumentReady(p.uuid, 15000);
          const cs = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
          const score = cs.length + (linked.has(String(p.uuid)) ? 1000 : 0);
          if (score > bestScore) { bestScore = score; pcb = p; }
        } catch (e) {}
      }
      if (!pcb) pcb = pcbs.find(p => linked.has(String(p.uuid))) || pcbs[pcbs.length - 1];

      try { await eda.dmt_EditorControl.openDocument(pcb.uuid); } catch (e) {}
      await eda.dmt_EditorControl.waitForDocumentReady(pcb.uuid, 15000);

      // 读 PCB 内容摘要（导出成功但空板 = 假成功）
      let components = 0;
      try { const cs = await eda.pcb_PrimitiveComponent.getAll(); components = (cs || []).length; } catch (e) {}
      let hasOutline = false;
      try {
        const pl = await eda.pcb_PrimitivePolyline.getAll().catch(() => []);
        hasOutline = (pl || []).some(x => Number(x.layer) === 11);
      } catch (e) {}
      return { pcbName: pcb.name, pcbUuid: pcb.uuid, components, hasOutline };
    `, { cliPath: cli, timeoutMs: 100_000 });

    if (!prep.ok || !prep.value?.pcbUuid) {
      return {
        ok: false,
        error: {
          code: 'NO_PCB',
          message: prep.value?.error ?? '没有可导出的 PCB 文档',
          fixHint: '先用 dmt_Board.createBoard(schematicUuid) 建板（PCB 会随板自动创建）',
        },
      };
    }

    const pcbUuid = prep.value.pcbUuid;
    const pcbName = prep.value.pcbName ?? 'PCB';
    const pcbContent = {
      components: prep.value.components ?? 0,
      hasOutline: prep.value.hasOutline ?? false,
    };

    const warnings: string[] = [];
    if (pcbContent.components === 0) {
      warnings.push('PCB 上没有元件，导出的是空板（Gerber 只有板框/钻孔）');
    }
    if (!pcbContent.hasOutline) {
      warnings.push('PCB 没有检测到板框，Gerber 可能缺少外形层，无法下单');
    }

    // 2) 逐个导出 + 落盘
    const files: FabFile[] = [];

    const exportOne = async (kind: FabFormat): Promise<void> => {
      // 暂存路径：ONLINE 沙箱下编辑器只能写 Temp/文档目录
      const staging = `${tmpdir().replace(/\\/g, '/')}/wish-fab-${kind}-${Date.now()}.raw`;
      const code = `
        const dir = ${q(dirUri)};
        const out = { ok: false, err: '', apiName: '', savedPath: '' };
        try {
          let f = null;
          if (${q(kind)} === 'gerber') {
            f = await eda.pcb_ManufactureData.getGerberFile('gerber', false, 'mm');
          } else if (${q(kind)} === 'bom') {
            // 注意：fileName 不带扩展名，否则会变成 bom.xlsx.xlsx
            f = await eda.pcb_ManufactureData.getBomFile('bom', 'xlsx');
          } else if (${q(kind)} === 'pickplace') {
            f = await eda.pcb_ManufactureData.getPickAndPlaceFile('pick-and-place.csv', 'csv', 'mm');
          } else if (${q(kind)} === 'netlist') {
            f = await eda.pcb_ManufactureData.getNetlistFile();
          }
          if (!f) { out.err = 'API 返回空'; return out; }
          let name = (f.name && String(f.name).trim()) || (${q(kind)} === 'gerber' ? 'gerber.zip' : ${q(kind)} === 'bom' ? 'bom.xlsx' : ${q(kind)} === 'pickplace' ? 'pick-and-place.csv' : 'netlist.txt');
          // Gerber 实测返回的 name 不带扩展名，但内容是 ZIP，必须补 .zip 否则打不开
          if (${q(kind)} === 'gerber' && !/\.zip$/i.test(name)) name = name + '.zip';
          const path = dir + '/' + name;
          // ONLINE 模式下 saveFileToFileSystem 只能写 EDA 自己的文档目录和 Temp，
          // 写项目目录会**静默返回 false**（实测：Temp ✅ / 文档目录 ✅ / 项目目录 ❌ / E:\ 根 ❌）。
          // 所以先试目标目录，失败就写暂存目录，再由 Node 的 fs 搬到目标（Node 不受编辑器沙箱限制）。
          let saved = false;
          try { saved = (await eda.sys_FileSystem.saveFileToFileSystem(path, f, name)) === true; } catch (e) {}
          if (saved) {
            out.ok = true; out.apiName = name; out.savedPath = path; out.viaStaging = false;
            return out;
          }
          const staging = ${q(staging)};
          let savedStage = false;
          try { savedStage = (await eda.sys_FileSystem.saveFileToFileSystem(staging, f, name)) === true; } catch (e) {}
          if (savedStage) {
            out.ok = true; out.apiName = name; out.savedPath = staging; out.viaStaging = true;
            return out;
          }
          out.err = '直接写与暂存写都返回 false';
        } catch (e) { out.err = String(e && e.message ? e.message : e).slice(0, 200); }
        return out;
      `;
      const r = await invoke<{ ok: boolean; err: string; apiName: string; savedPath: string; viaStaging: boolean }>(sessionId, code, {
        cliPath: cli,
        timeoutMs: 180_000,
      });
      const v = r.value;
      if (!r.ok || !v?.ok) {
        warnings.push(`${kind} 导出失败：${v?.err ?? '未知错误'}`);
        return;
      }
      let localPath = resolve(absDir, v.apiName);
      // 走了暂存目录：用 Node 搬到目标位置
      if (v.viaStaging && v.savedPath) {
        try {
          const { copyFileSync, rmSync } = await import('node:fs');
          copyFileSync(v.savedPath, localPath);
          rmSync(v.savedPath, { force: true });
          warnings.push(`${kind}：编辑器没法直写项目目录（ONLINE 沙箱），已用 Temp 中转`);
        } catch (err) {
          warnings.push(`${kind} 暂存文件搬运失败：${(err as Error).message}`);
          return;
        }
      }
      let bytes = 0;
      try {
        bytes = existsSync(localPath) ? statSync(localPath).size : 0;
      } catch {
        /* 统计失败不影响结果 */
      }
      const note =
        kind === 'pickplace'
          ? 'UTF-16LE + TAB 分隔（嘉立创要求），不是普通 UTF-8 CSV'
          : kind === 'bom'
            ? 'xlsx，可直接上传嘉立创下单'
            : undefined;
      files.push({
        kind,
        path: localPath,
        bytes,
        apiName: v.apiName,
        ...(note ? { note } : {}),
      });
    };

    for (const kind of formats) {
      await exportOne(kind);
    }

    if (files.length === 0) {
      return {
        ok: false,
        error: {
          code: 'FAB_EXPORT_FAILED',
          message: '所有格式都导出失败',
          ...(warnings.length ? { details: { warnings } } : {}),
        },
      };
    }

    const result: FabResult = {
      pcbName,
      outDir: absDir,
      files,
      pcbContent,
      warnings,
    };

    // 闸门结论随结果一起返回。强行导出（force）的文件带 unverified 标记，
    // Agent 和用户都能看出「这批文件没有通过制造检查」。
    const unverified = !gate.ok;
    return {
      ok: true,
      data: {
        ...result,
        gate: { ok: gate.ok, summary: gate.summary, ...(gate.issues.length ? { issues: gate.issues } : {}) },
        ...(unverified ? { unverified: true } : {}),
        hint: unverified
          ? '⚠ 这些文件**未通过制造前检查**（' + gate.summary + '），不能直接下单。先按 issues 修复，再不带 force 重新导出'
          : warnings.length > 0
            ? '有警告：先用 eda_place 在 PCB 上放元件、画板框，再重新导出才能下单'
            : gate.summary + '。制造文件已导出，可上传嘉立创下单',
      },
    };
  } catch (err) {
    return { ok: false, error: { code: 'FAB_FAILED', message: (err as Error).message } };
  }
}

/** 让 TypeScript 知道 activatePage/LcedaContext 被引用（避免误删 import） */
export type { LcedaContext };
void activatePage;