/**
 * `eda_check_footprint`：放置前检查一个器件的封装焊盘是否物理重叠。
 *
 * 数据来自 `LIB_Footprint.getGeometry(footprintUuid, libraryUuid)` —— 官方库和工程库都能查，
 * 所以 A 路径（只能用官方库）也能受益：虽然改不了官方封装，但**能提前知道这个器件有坑**，
 * 换一个同规格、封装合理的料。
 *
 * 实测本地库 26 个器件里 4 个（15%）焊盘比引脚间距还大，最严重的 C14289 重叠 93.6mil。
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

export async function edaCheckFootprint(
  input: { lcsc?: string; footprintUuid?: string; libraryUuid?: string },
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

  const code = (input.lcsc ?? '').trim().toUpperCase();
  let footprintUuid = (input.footprintUuid ?? '').trim();
  let libraryUuid = (input.libraryUuid ?? '').trim();
  let deviceName = '';

  // 给了 C 码但没给 footprintUuid → 先查器件拿封装
  if (!footprintUuid) {
    if (!/^C\d+$/.test(code)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_LCSC',
          message: '要么给 lcsc（如 C1525），要么给 footprintUuid + libraryUuid',
        },
      };
    }
    const hits = await searchDevice(
      { sessionId: st.sessionId, cliPath: found.path },
      code,
      10,
    ).catch(() => []);
    const exact = hits.find((h) => (h.supplierId ?? '').toUpperCase() === code);
    if (!exact) {
      return {
        ok: false,
        error: {
          code: 'COMPONENT_NOT_FOUND',
          message: `官方综合库里找不到 ${code}`,
          fixHint: '用 eda_search 搜规格，或者这个器件只在本地库（本地库器件已在生成期归一化过）',
        },
      };
    }
    footprintUuid = String(exact.footprintUuid ?? '');
    libraryUuid = String(exact.libraryUuid ?? '');
    deviceName = String(exact.name ?? '');
    if (!footprintUuid) {
      return {
        ok: false,
        error: {
          code: 'DEVICE_NO_PINS',
          message: `${code} 没有关联封装`,
          fixHint: '这个器件在库里没有封装定义，放上 PCB 也不会有焊盘',
        },
      };
    }
  }

  const geo = await invoke<{ ok: boolean; err?: string; pads: FootprintPad[] }>(
    st.sessionId,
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
    { cliPath: found.path, timeoutMs: 120_000 },
  );

  if (!geo.ok || !geo.value?.ok) {
    return {
      ok: false,
      error: {
        code: 'FOOTPRINT_READ_FAILED',
        message: geo.value?.err ?? '读不到封装几何',
        fixHint: '确认 footprintUuid 和 libraryUuid 是同一个库里的；工程库要用 lib 的 uuid 不是文档 uuid',
      },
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
    } satisfies CheckFootprintResult,
  };
}