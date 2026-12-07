/**
 * 报告数据生成：把一次实跑的结果导出成 `window.__WISH__` v2 结构。
 *
 * 前端（`ui/report.html`）只读这个结构，不猜、不写死业务数字。
 * 契约见 `ui/DATA-CONTRACT-v2.md`。
 *
 * 数据来源全部是**实跑证据**，不是编的：
 *  · `eda_review`  → review 段（ERC / DRC / DFM / mustFix / blocked）
 *  · `eda_pcb_status` → pcb 段
 *  · `eda_fab` → artifacts 段（真实文件的字节数与 SHA256）
 *  · `eda_snapshot` → shots 段（PNG 转 dataUri）
 *
 * 原则：**拿不到的就留空，不编**。缺失的区块前端会隐藏，而不是显示假数据。
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { ToolContext } from '../agent/types.ts';
import { invoke, locateCli } from '../lceda/cli.ts';

type EdaState = {
  sessionId?: string;
  projectId?: string;
  schematicName?: string;
  pageName?: string;
  pageUuid?: string;
  schematicUuid?: string;
  boardName?: string;
};

function edaState(ctx: ToolContext): EdaState {
  const d = (ctx.session.state.design as { eda?: EdaState } | null) ?? {};
  return d.eda ?? {};
}

/** 报告结构（v2） */
export type WishReportV2 = {
  meta: { schema: string; generatedAt: string; reproduce: string; source: string };
  project: Record<string, unknown>;
  spec: Record<string, unknown>;
  select: unknown[];
  bom: Record<string, unknown>;
  verify: Record<string, unknown>;
  diff: Record<string, unknown>;
  artifacts: Array<{ name: string; kind: string; sizeKb: number; sha256: string; verified: boolean }>;
  review?: Record<string, unknown>;
  pcb?: Record<string, unknown>;
  shots?: Array<{ kind: string; path: string; bytes: number; dataUri: string }>;
};

/** 把本地文件转成 dataUri（内联，保证报告零外链） */
function toDataUri(path: string): string | null {
  try {
    if (!existsSync(path)) return null;
    const buf = readFileSync(path);
    // PNG 魔数
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return `data:image/png;base64,${buf.toString('base64')}`;
    }
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      return `data:image/jpeg;base64,${buf.toString('base64')}`;
    }
    return null;
  } catch {
    return null;
  }
}

function sha256Of(path: string): string {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return '';
  }
}

/**
 * 采集报告数据。
 *
 * @param input.reviewResult 已经跑过的 eda_review 结果（优先用它，避免重复跑）
 * @param input.fabDir 制造文件目录（相对工程目录）
 * @param input.snapshotPath 原理图截图路径（相对工程目录）
 */
export async function collectReportData(
  input: {
    reviewResult?: Record<string, unknown>;
    fabDir?: string;
    snapshotPath?: string;
    spec?: Record<string, unknown>;
  },
  ctx: ToolContext,
): Promise<WishReportV2> {
  const st = edaState(ctx);
  const projectDir = ctx.session.state.projectDir;
  const warnings: string[] = [];

  const report: WishReportV2 = {
    meta: {
      schema: 'wish-report/v2',
      generatedAt: new Date().toISOString(),
      reproduce: `node src/cli.ts agent "<目标>" ${projectDir}`,
      source: 'a-path',
    },
    project: {
      name: basename(resolve(projectDir)),
      boardName: st.boardName ?? '',
      schematicName: st.schematicName ?? '',
      pageName: st.pageName ?? '',
    },
    spec: input.spec ?? {},
    select: [],
    bom: {},
    verify: {},
    diff: {},
    artifacts: [],
  };

  // ---- review：优先用传入的结果，否则现场跑 ----
  // 注意字段对齐：eda_review 里 PCB 的 DRC 结果放在 `pcb.drc`，
  // 但契约（ui/DATA-CONTRACT-v2.md）把它平铺成 `pcbDrc`，前端按契约渲染。
  const normalizeReview = (raw: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...raw };
    const pcbPart = raw.pcb as { drc?: Record<string, unknown>; skipped?: string[] } | undefined;
    if (pcbPart?.drc) {
      out.pcbDrc = { ...pcbPart.drc, ...(pcbPart.skipped ? { skipped: pcbPart.skipped } : {}) };
      delete out.pcb;
    }
    return out;
  };

  if (input.reviewResult) {
    report.review = normalizeReview(input.reviewResult);
  } else if (st.sessionId) {
    try {
      const { edaReview } = await import('../tools/eda-review.ts');
      const r = await edaReview({ scope: 'all' }, ctx);
      if (r.ok) {
        report.review = normalizeReview(r.data as Record<string, unknown>);
      } else {
        warnings.push(`审查没跑成：${r.error.message}`);
      }
    } catch (err) {
      warnings.push(`审查异常：${(err as Error).message}`);
    }
  }

  // ---- pcb 段：直接问编辑器 ----
  if (st.sessionId) {
    try {
      const found = await invoke<{ pcbUuid?: string }>(st.sessionId, `
        const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
        const b = (boards || []).find(x => x.pcb) || null;
        return { pcbUuid: b && b.pcb ? b.pcb.uuid : undefined };
      `, { cliPath: locateCli().path ?? '', timeoutMs: 40_000 });

      if (found.value?.pcbUuid) {
        const stat = await invoke<Record<string, unknown>>(st.sessionId, `
          const uuid = ${JSON.stringify(found.value.pcbUuid)};
          await eda.dmt_EditorControl.openDocument(uuid);
          await eda.dmt_EditorControl.waitForDocumentReady(uuid, 20000);
          const comps = (await eda.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
          let pads = 0;
          try { pads = ((await eda.pcb_PrimitivePad.getAll()) || []).length; } catch (e) {}
          let outline = 0;
          try {
            const pl = (await eda.pcb_PrimitivePolyline.getAll()) || [];
            outline = pl.filter(x => Number(x.layer) === 11).length;
          } catch (e) {}
          let ratlines = 0;
          try { ratlines = ((await eda.pcb_Document.getRatlines()) || []).length; } catch (e) {}
          const boards = await eda.dmt_Board.getAllBoardsInfo().catch(() => []);
          const b = (boards || []).find(x => x.pcb && x.pcb.uuid === uuid);
          return {
            name: b && b.pcb ? b.pcb.name : 'PCB',
            components: comps.length,
            designators: comps.map(c => c.designator || '').filter(Boolean),
            pads, outlineCount: outline, ratlines,
            hasOutline: outline > 0,
          };
        `, { cliPath: locateCli().path ?? '', timeoutMs: 90_000 });
        if (stat.ok && stat.value) {
          report.pcb = {
            ...stat.value,
            warnings: Number(stat.value.outlineCount ?? 0) === 0 ? ['没有板框，Gerber 缺外形层'] : [],
          };
        }
      }
    } catch (err) {
      warnings.push(`PCB 状态读取失败：${(err as Error).message}`);
    }
  }

  // ---- artifacts：扫描 fab 目录，算真实 SHA ----
  const fabDir = resolve(projectDir, input.fabDir ?? 'build/fab');
  if (existsSync(fabDir)) {
    try {
      const { readdirSync } = await import('node:fs');
      for (const name of readdirSync(fabDir)) {
        const full = resolve(fabDir, name);
        let size = 0;
        try {
          size = statSync(full).size;
        } catch {
          continue;
        }
        const kind = /\.zip$/i.test(name)
          ? 'gerber'
          : /\.xlsx?$/i.test(name)
            ? 'bom'
            : /\.csv$/i.test(name)
              ? 'pickplace'
              : 'other';
        report.artifacts.push({
          name,
          kind,
          sizeKb: Math.round((size / 1024) * 10) / 10,
          sha256: sha256Of(full),
          verified: size > 0,
        });
      }
    } catch (err) {
      warnings.push(`制造文件扫描失败：${(err as Error).message}`);
    }
  }

  // ---- shots：把截图内联 ----
  const shotCandidates = [
    { kind: 'schematic', path: resolve(projectDir, input.snapshotPath ?? 'build/schematic.png') },
  ];
  const shots: NonNullable<WishReportV2['shots']> = [];
  for (const s of shotCandidates) {
    const uri = toDataUri(s.path);
    if (!uri) continue;
    let bytes = 0;
    try {
      bytes = statSync(s.path).size;
    } catch {
      /* 读不到大小不影响展示 */
    }
    shots.push({ kind: s.kind, path: s.path, bytes, dataUri: uri });
  }
  if (shots.length > 0) report.shots = shots;

  if (warnings.length > 0) {
    (report.meta as Record<string, unknown>).warnings = warnings;
  }

  return report;
}