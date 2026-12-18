/**
 * 器件三件套构建器（供 CLI 与脚本共用）。
 *
 * 输入 C 码，输出 `<library>/parts/<C码>.part.eprj3`（SYMBOL + FOOTPRINT + DEVICE）。
 * 构建后立即用官方校验器验证；不通过就不落盘，避免污染本地库。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ProjectFile } from '../../lib/eprj3/doc.ts';
import { clientId, stableId, stableUuid } from '../../lib/eprj3/ids.ts';
import { validateSourceFile } from '../../lib/eprj3/validate.ts';
import { fetchPartSource } from '../../lib/partlib/build.ts';
import { emitSymbolFromShape } from '../../lib/shape/symbol.ts';
import { emitFootprintFromShape } from '../../lib/shape/footprint.ts';
import { emitDevice } from '../../lib/shape/device.ts';
import type { ShapeCircle, ShapePad, ShapePoly, ShapeTrack } from '../../lib/shape/parser.ts';

import { enabled } from '../../lib/partlib/data-policy.ts';
export const DEFAULT_LIBRARY_DIR = resolve(import.meta.dirname, '../../../library/parts');

export type BuildPartResult =
  | {
      ok: true;
      code: string;
      path: string;
      records: number;
      bytes: number;
      pads: number;
      pins: number;
      skipped: string[];
      /** 生成期为避免焊盘重叠而压小的尺寸（空数组=原尺寸就合理） */
      padAdjustments?: Array<{ axis: 'w' | 'h'; from: number; to: number; pitch: number }>;
    }
  | { ok: false; code: string; error: string };

export type BuildPartOptions = {
  libraryDir?: string;
  /** 已存在时是否重建 */
  force?: boolean;
  timeoutMs?: number;
};

export function partFilePath(code: string, libraryDir = DEFAULT_LIBRARY_DIR): string {
  return join(libraryDir, `${code.toUpperCase()}.part.eprj3`);
}

/** 构建一个器件的三件套并写入本地库 */
export async function buildPartTriad(code: string, opts: BuildPartOptions = {}): Promise<BuildPartResult> {
  const libDir = opts.libraryDir ?? DEFAULT_LIBRARY_DIR;
  if (resolve(libDir) === DEFAULT_LIBRARY_DIR && !enabled('local-parts'))
    return {ok:false,code:code.toUpperCase(),error:'local-parts disabled'};
  const outPath = partFilePath(code, libDir);

  if (!opts.force && existsSync(outPath)) {
    try {
      const text = readText(outPath);
      const records = text.split('\n').filter(Boolean).length;
      return {
        ok: true,
        code: code.toUpperCase(),
        path: outPath,
        records,
        bytes: Buffer.byteLength(text),
        pads: 0,
        pins: 0,
        skipped: ['已存在，跳过重建（--force 可强制）'],
      };
    } catch {
      // 读失败则继续重建
    }
  }

  let src;
  try {
    src = await fetchPartSource(code, { timeoutMs: opts.timeoutMs ?? 25_000 });
  } catch (err) {
    return { ok: false, code: code.toUpperCase(), error: `拉取失败：${(err as Error).message}` };
  }

  const projectId = `part-${code}`;
  const symbolUuid = stableUuid(`symbol/${code}`);
  const footprintUuid = stableUuid(`footprint/${code}`);
  const deviceUuid = stableUuid(`device/${code}`);

  const pads = src.footprint.items.filter((i): i is ShapePad => i.kind === 'pad');
  const polys = src.footprint.items.filter((i): i is ShapePoly => i.kind === 'poly');
  const tracks = src.footprint.items.filter((i): i is ShapeTrack => i.kind === 'track');
  const circles = src.footprint.items.filter((i): i is ShapeCircle => i.kind === 'circle');

  const file = new ProjectFile(clientId(), 1700000000000);
  file.doc('SYMBOL', symbolUuid, (d) => {
    emitSymbolFromShape(
      d,
      {
        key: code.toUpperCase(),
        title: src.meta.mpn || code,
        description: '',
        bbox: src.symbol.bbox,
        pins: src.symbol.pins,
        rects: src.symbol.rects,
        ellipses: src.symbol.ellipses,
      },
      projectId,
    );
  });

  let skipped: string[] = [];
  let padAdjustments: Array<{ axis: 'w' | 'h'; from: number; to: number; pitch: number }> = [];
  file.doc('FOOTPRINT', footprintUuid, (d) => {
    const info = emitFootprintFromShape(
      d,
      {
        key: code.toUpperCase(),
        title: src.meta.package || code,
        description: '',
        origin: {
          x: src.footprint.bbox.x + src.footprint.bbox.width / 2,
          y: src.footprint.bbox.y + src.footprint.bbox.height / 2,
        },
        pads,
        polys,
        tracks,
        circles,
      },
      projectId,
    );
    skipped = info.skipped;
    padAdjustments = info.padAdjustments ?? [];
  });

  file.doc('DEVICE', deviceUuid, (d) => {
    emitDevice(d, {
      key: code.toUpperCase(),
      title: src.meta.mpn || code,
      symbolUuid,
      footprintUuid,
      meta: src.meta,
    });
  });

  const text = file.text();
  mkdirSync(libDir, { recursive: true });
  // 先写临时文件校验，通过再落盘
  const tmpPath = `${outPath}.tmp`;
  writeFileSync(tmpPath, text, 'utf-8');
  const report = validateSourceFile(tmpPath);
  if (!report.ok) {
    return {
      ok: false,
      code: code.toUpperCase(),
      error: `生成的文件未通过校验：${report.summary.error} error（${report.diagnostics[0]?.code ?? '?'}）`,
    };
  }
  writeFileSync(outPath, text, 'utf-8');

  return {
    ok: true,
    code: code.toUpperCase(),
    path: outPath,
    records: file.lineCount,
    bytes: Buffer.byteLength(text),
    pads: pads.length,
    pins: src.symbol.pins.length,
    skipped,
    ...(padAdjustments.length > 0 ? { padAdjustments } : {}),
  };
}

/** 批量构建；失败的收集起来但不中断 */
export async function buildPartsTriad(
  codes: string[],
  opts: BuildPartOptions & { delayMs?: number; onProgress?: (done: number, total: number, r: BuildPartResult) => void } = {},
): Promise<{ built: string[]; failed: Array<{ code: string; error: string }> }> {
  const built: string[] = [];
  const failed: Array<{ code: string; error: string }> = [];
  const delay = opts.delayMs ?? 900;

  for (const [i, code] of codes.entries()) {
    const r = await buildPartTriad(code, opts);
    if (r.ok) built.push(r.code);
    else failed.push({ code: r.code, error: r.error });
    opts.onProgress?.(i + 1, codes.length, r);
    if (i + 1 < codes.length) await new Promise((res) => setTimeout(res, delay));
  }
  return { built, failed };
}

function readText(p: string): string {
  return readFileSync(p, 'utf-8');
}
