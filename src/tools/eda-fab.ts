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
import { readSchematicNetlist, type PinNet } from '../lceda/schematic-netlist.ts';
import { BOARD_LIST_JS, type BoardInfo } from '../lceda/pcb-resolve.ts';
import { judgeGate, GATE_COLLECT_JS, type GateRaw } from '../lceda/fab-gate.ts';

type EdaState = {
  sessionId?: string;
  projectId?: string;
  schematicName?: string;
  pageName?: string;
  pageUuid?: string;
  boardName?: string;
  schematicUuid?: string;
  intent?: { nets: PinNet[] };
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

    const list = await invoke<BoardInfo[]>(sessionId, BOARD_LIST_JS, { cliPath: cli });
    const boards: BoardInfo[] = list.ok && Array.isArray(list.value) ? list.value : [];
    const matches = boards.filter(board =>
      board.pcb?.uuid && (st.schematicUuid
        ? board.schematic?.uuid === st.schematicUuid
        : Boolean(st.pageUuid && board.schematic?.page?.some(page => page.uuid === st.pageUuid))),
    );
    const board = matches.length === 1 ? matches[0] : undefined;
    const pcbUuid = board?.pcb?.uuid;
    if (!pcbUuid) {
      return { ok: false, error: { code: 'FAB_GATE_BLOCKED', message: '无法唯一确定当前原理图关联的 PCB' } };
    }
    const pcbName = board?.pcb?.name ?? 'PCB';
    const schematicNets = await readSchematicNetlist(sessionId, cli, st.pageUuid);
    const collected = await invoke<GateRaw>(sessionId,
      'const pcbUuid = ' + q(pcbUuid) + ';\n' + GATE_COLLECT_JS,
      { cliPath: cli, timeoutMs: 120_000 },
    ).catch(() => null);
    const facts = collected?.ok ? collected.value : undefined;
    const gate = judgeGate({
      layers: facts?.layers,
      pcbFound: Boolean(facts?.pcbFound),
      drcAvailable: Boolean(facts?.drcAvailable),
      drcPassed: facts?.drcPassed ?? null,
      violations: facts?.violations ?? [],
      ratlines: facts?.ratlines ?? null,
      ratlineNets: facts?.ratlineNets,
      schematicNets,
      pcbNets: facts?.pcbNets ?? null,
      declaredNets: st.intent?.nets ?? [],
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

    const prep = await invoke<{ components: number; hasOutline: boolean }>(sessionId, `
      const comps = await eda.pcb_PrimitiveComponent.getAll();
      const outline = await eda.pcb_PrimitivePolyline.getAll();
      return { components: comps.length, hasOutline: outline.some(x => Number(x.layer) === 11) };
    `, { cliPath: cli });
    if (!prep.ok || !prep.value || (!input.force && (!prep.value.components || !prep.value.hasOutline))) {
      return { ok: false, error: { code: 'FAB_GATE_BLOCKED', message: '目标 PCB 的元件或板框缺失，或无法读取' } };
    }
    const pcbContent = prep.value;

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
          await eda.dmt_EditorControl.openDocument(${q(pcbUuid)});
          if (!await eda.dmt_EditorControl.waitForDocumentReady(${q(pcbUuid)}, 20000)) {
            out.err = '目标 PCB 未就绪';
            return out;
          }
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
      if (bytes <= 0) { warnings.push(kind + ' 文件为空或无法读取'); return; }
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

    if (files.length !== new Set(formats).size) {
      return {
        ok: false,
        error: {
          code: 'FAB_EXPORT_FAILED',
          message: '制造文件不齐全',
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
    const unverified = !gate.ok || !pcbContent.components || !pcbContent.hasOutline;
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
