import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * 过孔放行判据：**router 判过的，DRC 必须也判过**。
 *
 * 实测踩过的坑：`viaBlocked` 原来只写 `d < viaDia`（只保证不重叠），
 * 于是孔径 24mil 的两个孔相距 25mil 放行，但 DRC 算边距 = 25-24 = 1mil < 5.9mil
 * → 报 DRC_TRACE_SPACING。router 说过了、DRC 说不过，Agent 只能反复重试。
 *
 * 这里把判据抽出来单测，保证：
 *   · 过孔-过孔：孔心距 >= 孔径 + 间距
 *   · 过孔-走线：边到边 >= 间距
 */

type Via = { net: string; x: number; y: number };
type Line = { net: string; x1: number; y1: number; x2: number; y2: number; width: number };

const VIA_DIA = 24;
const CLEAR = 8; // router 的 clearanceMil 默认值

/** 复刻 eda-route.ts 里 viaBlocked 对「过孔」的判定 */
function viaVsVia(cand: Via, placed: Via[]): string | null {
  for (const v of placed) {
    if (v.net === cand.net) continue;
    const d = Math.hypot(v.x - cand.x, v.y - cand.y);
    if (d < VIA_DIA + CLEAR) return `孔心距 ${d.toFixed(1)} < ${VIA_DIA + CLEAR}`;
  }
  return null;
}

/** 复刻 viaBlocked 对「走线」的判定（点到线段 + 边到边） */
function viaVsLine(cand: Via, lines: Line[]): string | null {
  for (const ln of lines) {
    if (ln.net && ln.net === cand.net) continue;
    const vx = ln.x2 - ln.x1;
    const vy = ln.y2 - ln.y1;
    const wx = cand.x - ln.x1;
    const wy = cand.y - ln.y1;
    const len2 = vx * vx + vy * vy;
    let t = len2 > 0 ? (wx * vx + wy * vy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const px = ln.x1 + vx * t;
    const py = ln.y1 + vy * t;
    const d = Math.hypot(cand.x - px, cand.y - py);
    const edgeGap = d - VIA_DIA / 2 - ln.width / 2;
    if (edgeGap < CLEAR) return `边距 ${edgeGap.toFixed(1)} < ${CLEAR}`;
  }
  return null;
}

test('过孔-过孔：刚好不重叠但间距不足 → 必须拦', () => {
  // 关键回归：孔心距 25 > 孔径 24（不重叠），但边距只有 1mil < 8mil
  const r = viaVsVia({ net: 'GND', x: 0, y: 0 }, [{ net: 'VCC', x: 25, y: 0 }]);
  assert.ok(r, '这种情况必须拦住——DRC 会报 TRACE_SPACING');
  assert.match(r!, /孔心距/);
});

test('过孔-过孔：间距足够 → 放行', () => {
  // 孔心距 32 = 孔径 24 + 间距 8，刚好达标
  assert.equal(viaVsVia({ net: 'GND', x: 0, y: 0 }, [{ net: 'VCC', x: 32, y: 0 }]), null);
  assert.equal(viaVsVia({ net: 'GND', x: 0, y: 0 }, [{ net: 'VCC', x: 0, y: 40 }]), null);
});

test('过孔-过孔：同网络不拦（本来就该连）', () => {
  assert.equal(viaVsVia({ net: 'GND', x: 0, y: 0 }, [{ net: 'GND', x: 1, y: 0 }]), null);
});

test('过孔-走线：贴太近 → 必须拦', () => {
  // 走线宽 10，半宽 5；过孔半径 12；中心距 18 → 边距 = 18-12-5 = 1 < 8
  const r = viaVsLine({ net: 'GND', x: 0, y: 0 }, [
    { net: 'VCC', x1: -100, y1: 18, x2: 100, y2: 18, width: 10 },
  ]);
  assert.ok(r, '过孔离走线太近必须拦（DRC 把过孔当 width=viaDia 的线一起算）');
});

test('过孔-走线：间距足够 → 放行', () => {
  // 中心距 25 → 边距 = 25-12-5 = 8，刚好达标
  assert.equal(
    viaVsLine({ net: 'GND', x: 0, y: 0 }, [{ net: 'VCC', x1: -100, y1: 25, x2: 100, y2: 25, width: 10 }]),
    null,
  );
});

test('过孔-走线：同网络不拦', () => {
  assert.equal(
    viaVsLine({ net: 'GND', x: 0, y: 0 }, [{ net: 'GND', x1: -100, y1: 0, x2: 100, y2: 0, width: 10 }]),
    null,
  );
});

test('过孔-走线：线段端点最近时也能算对（不是只看中点）', () => {
  // 走线从 (30,0) 到 (100,0)，过孔在 (0,0)。
  // 最近点是端点 (30,0)，中心距 30 → 边距 = 30 - 12(孔半径) - 5(线半宽) = 13，达标
  const far = viaVsLine({ net: 'GND', x: 0, y: 0 }, [
    { net: 'VCC', x1: 30, y1: 0, x2: 100, y2: 0, width: 10 },
  ]);
  assert.equal(far, null, '端点距离 30，边距 13 应放行');

  // 端点移到 (24,0)：中心距 24 → 边距 = 24-12-5 = 7 < 8，必须拦
  const near = viaVsLine({ net: 'GND', x: 0, y: 0 }, [
    { net: 'VCC', x1: 24, y1: 0, x2: 100, y2: 0, width: 10 },
  ]);
  assert.ok(near, '端点靠近时必须拦住——证明用的是最近点而不是中点（中点在 62，会误判放行）');
});