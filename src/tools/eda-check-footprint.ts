/**
 * `eda_check_footprint`：放置前检查器件的封装焊盘是否物理重叠。
 *
 * 数据来自 `LIB_Footprint.getGeometry(footprintUuid, libraryUuid)` —— 官方库和工程库都能查，
 * 所以 A 路径（只能用官方库）也能受益：虽然改不了官方封装，但**能提前知道这个器件有坑**，
 * 换一个同规格、封装合理的料。
 *
 * 实测本地库 26 个器件里 4 个（15%）焊盘比引脚间距还大，最严重的 C14289 重叠 93.6mil。
 *
 * **支持批量**：实测 Agent 换了 U1 之后又单独查了两个电容，一共 4 次调用。
 * 一次传多个 C 码能把这步压成 1 次，省 3 步——步数在 30 上限下很珍贵。
 */

import { invoke, locateCli } from '../lceda/cli.ts';
import { searchDevice } from '../lceda/workflow.ts';
import { auditPads, type FootprintPad, type FootprintAudit } from '../lceda/footprint-audit.ts';
import type { ToolContext, ToolResult } from '../agent/types.ts';

export type CheckFootprintResult = FootprintAudit & {
  lcsc: string;
  deviceName: string;
  footprintUuid: string;
  libraryUuid: string;
  /** 官方库（改不了）还是工程/本地库（能修） */
  libraryKind: 'official' | 'project' | 'unknown';
  hint: string;
};

type OneResult =
  | { ok: true; data: CheckFootprintResult }
  | { ok: false; lcsc: string; code: string; message: string };

type Ctx = { sessionId: string; cliPath: string };

/** 查一个器件的封装并体检。 */
async function checkOne(
  ctx: Ctx,
  input: { lcsc?: string; footprintUuid?: string; libraryUuid?: string },
): Promise<OneResult> {
  const code = (input.lcsc ?? '').trim().toUpperCase();
  let footprintUuid = (input.footprintUuid ?? '').trim();
  let libraryUuid = (input.libraryUuid ?? '').trim();
  let deviceName = '';

  // 给了 C 码但没给 footprintUuid → 先查器件拿封装
  if (!footprintUuid) {
    if (!/^C\d+$/.test(code)) {
      return { ok: false, lcsc: code, code: 'INVALID_LCSC', message: 'C 码格式不对（要形如 C1234）' };
    }
    const hits = await searchDevice({ sessionId: ctx.sessionId, cliPath: ctx.cliPath }, code, 10).catch(
      () => [],
    );
    const exact = hits.find((h) => (h.supplierId ?? '').toUpperCase() === code);
    if (!exact) {
      return {
        ok: false,
        lcsc: code,
        code: 'COMPONENT_NOT_FOUND',
        message: '官方综合库里找不到这个 C 码',
      };
    }
    footprintUuid = String(exact.footprintUuid ?? '');
    libraryUuid = String(exact.libraryUuid ?? '');
    deviceName = String(exact.name ?? '');
    if (!footprintUuid) {
      return {
        ok: false,
        lcsc: code,
        code: 'NO_FOOTPRINT',
        message: '这个器件在库里没有关联封装（放上 PCB 也不会有焊盘）',
      };
    }
  }

  const geo = await invoke<{ ok: boolean; err?: string; pads: FootprintPad[] }>(
    ctx.sessionId,
    `
    try {
      const g = await eda.lib_Footprint.getGeometry(
        ${JSON.stringify(footprintUuid)},
        ${JSON.stringify(libraryUuid)}
      );
      const pads = ((g && g.pads) || []).map(p => ({
        num: String(p.padNumber ?? ''),
        x: Number(p.x ?? 0),
        y: Number(p.y ?? 0),
        w: Number(p.width ?? 0),
        h: Number(p.height ?? 0),
        shape: String(p.shape ?? ''),
      }));
      return { ok: true, pads };
    } catch (e) {
      return { ok: false, err: String(e && e.message ? e.message : e).slice(0, 200), pads: [] };
    }
  `,
    { cliPath: ctx.cliPath, timeoutMs: 120_000 },
  );

  if (!geo.ok || !geo.value?.ok) {
    return {
      ok: false,
      lcsc: code,
      code: 'FOOTPRINT_READ_FAILED',
      message: geo.value?.err ?? '读不到封装几何',
    };
  }

  const audit = auditPads(geo.value.pads ?? []);
  const libraryKind: CheckFootprintResult['libraryKind'] =
    libraryUuid === 'project' ? 'project' : libraryUuid ? 'official' : 'unknown';

  const hint =
    audit.verdict === 'ok'
      ? `封装没问题，可以放心放（${audit.pads} 个焊盘，焊盘最大 ${audit.maxPad.w.toFixed(1)}x${audit.maxPad.h.toFixed(1)}mil）`
      : libraryKind === 'official'
        ? '**这是官方库封装，改不了**。放上板会短路——换一个同规格、封装合理的器件（eda_find_substitute 可以找），' +
          '或者放上去之后用 eda_pcb_fix_pads 修（但那只治当前板）'
        : '这个封装能修：用 eda_pcb_fix_pads 在板上缩小焊盘；如果是本地库器件，重建时会自动归一化';

  return {
    ok: true,
    data: {
      lcsc: code,
      deviceName,
      footprintUuid,
      libraryUuid,
      libraryKind,
      ...audit,
      hint,
    },
  };
}

export async function edaCheckFootprint(
  input: {
    lcsc?: string;
    lcscs?: string[];
    footprintUuid?: string;
    libraryUuid?: string;
  },
  ctx: ToolContext,
): Promise<ToolResult> {
  const st = (ctx.session.state.design as { eda?: { sessionId?: string } } | null)?.eda;
  if (!st?.sessionId) {
    return { ok: false, error: { code: 'NO_CONTEXT', message: '先调用 eda_project 建立工程上下文' } };
  }
  const found = locateCli();
  if (!found.path) {
    return { ok: false, error: { code: 'NO_CLI', message: found.error ?? '找不到 CLI' } };
  }
  const c: Ctx = { sessionId: st.sessionId, cliPath: found.path };

  // ---- 批量模式 ----
  const batch = (input.lcscs ?? []).map((x) => String(x).trim().toUpperCase()).filter(Boolean);
  if (batch.length > 0) {
    // 去重 + 限量（每次都要连编辑器读封装，太多会很慢）
    const uniq = [...new Set(batch)].slice(0, 12);
    const results: OneResult[] = [];
    for (const code of uniq) results.push(await checkOne(c, { lcsc: code }));

    const passed = results.filter((r) => r.ok && r.data.verdict === 'ok');
    const failed = results.filter((r) => r.ok && r.data.verdict === 'overlap');
    const errored = results.filter((r) => !r.ok);

    return {
      ok: true,
      data: {
        checked: uniq.length,
        /** 封装没问题、可直接放的 */
        usable: passed.map((r) => (r.ok ? r.data.lcsc : '')),
        /** 焊盘重叠、放上板会短路的 */
        blocked: failed.map((r) => {
          if (!r.ok) return { lcsc: '', reason: '' };
          const worst = r.data.overlaps[0];
          return {
            lcsc: r.data.lcsc,
            reason: worst ? `${worst.a}与${worst.b} 沿${worst.axis}压进${worst.depth}mil` : '焊盘重叠',
          };
        }),
        /** 查不到的 */
        errors: errored.map((r) => (r.ok ? { lcsc: '', code: '', message: '' } : { lcsc: r.lcsc, code: r.code, message: r.message })),
        details: results.map((r) => (r.ok ? r.data : { lcsc: r.lcsc, error: r.message })),
        hint:
          passed.length > 0
            ? `**可用：${passed.map((r) => (r.ok ? r.data.lcsc : '')).join('、')}**` +
              (failed.length > 0
                ? `；排除 ${failed.length} 个（焊盘重叠）：${failed.map((r) => (r.ok ? r.data.lcsc : '')).join('、')}`
                : '')
            : failed.length > 0
              ? `这批 ${failed.length} 个器件封装都有问题，换一批候选（eda_search 搜别的厂商/规格）`
              : '一个都没查到，先用 eda_search 确认 C 码真实存在',
      },
    };
  }

  // ---- 单器件模式 ----
  if (!input.footprintUuid && !input.lcsc) {
    return {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: '要么给 lcsc（单个）或 lcscs（批量），要么给 footprintUuid + libraryUuid',
        fixHint: '批量体检传 lcscs:["C1234","C5678"]，一次查完比逐个查省步数',
      },
    };
  }

  const one = await checkOne(c, input);
  if (!one.ok) {
    return {
      ok: false,
      error: {
        code: one.code,
        message: one.message,
        fixHint:
          one.code === 'COMPONENT_NOT_FOUND'
            ? '用 eda_search 搜规格，或者这个器件只在本地库（本地库器件已在生成期归一化过）'
            : undefined,
      },
    };
  }
  return { ok: true, data: one.data };
}