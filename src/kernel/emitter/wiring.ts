/**
 * 连线 emitter：把网络方案画成 WIRE / LINE / NET 标签。
 *
 * 几何约定：
 *  · 坐标单位 0.01 inch（与 SCH 族一致）；
 *  · 引脚绝对坐标 = 元件位置 + 符号内引脚相对坐标（元件旋转暂只支持 0°）；
 *  · 每个网络一个 WIRE 组，组内多条 LINE，网络名挂在该组的 ATTR 上。
 */

import type { DocWriter } from '../../lib/eprj3/doc.ts';
import { stableId } from '../../lib/eprj3/ids.ts';

export type WirePin = {
  /** `REFDES.PIN` */
  ref: string;
  /** 图页绝对坐标（0.01inch） */
  x: number;
  y: number;
};

export type WireNet = {
  name: string;
  pins: WirePin[];
};

export type EmitWiringResult = {
  wires: number;
  segments: number;
  skipped: string[];
};

/** 引脚绝对坐标 = 元件位置 + 符号内相对坐标 */
export function absolutePin(
  comp: { refdes: string; xUnit: number; yUnit: number; rotation?: number },
  pin: { number: string; x: number; y: number },
): WirePin & { ref: string } {
  const r = ((comp.rotation ?? 0) % 360) * (Math.PI / 180);
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  return {
    ref: `${comp.refdes}.${pin.number}`,
    x: comp.xUnit + pin.x * cos - pin.y * sin,
    y: comp.yUnit + pin.x * sin + pin.y * cos,
  };
}

const STYLE = {
  strokeColor: null,
  strokeStyle: null,
  fillColor: null,
  strokeWidth: null,
  fillStyle: null,
};

/**
 * 把一个网络画成一条主干 + 若干分支（L 形）。
 * 用最小生成树式的"先接最近点"来减少交叉：按到主干的横向距离排序。
 */
export function emitWiring(
  doc: DocWriter,
  sheetKey: string,
  nets: WireNet[],
): EmitWiringResult {
  let wires = 0;
  let segments = 0;
  const skipped: string[] = [];

  for (const [ni, net] of nets.entries()) {
    if (net.pins.length < 2) {
      // **单引脚网络也要建 WIRE + 一段引出线，否则网络名会丢。**
      //
      // 解码器（kernel/netlist）读网络的规则是：
      //   ATTR(key=NET) 的 parentId 必须指向一个 WIRE，
      //   且该 WIRE 必须至少有一条 LINE 连上（`if (!w || w.node === null) continue`）。
      //
      // 所以单引脚网络如果什么都不画，VBUS_5V / GND 这类只有一个脚的电源网络
      // 就没有名字，引脚退化成 N$1 / N$2 —— 名字不再匹配电源模式，
      // 被 ERC 当成"信号网络只有一个脚"报 error。
      // 分压场景所有网络都是 2 脚，因此掩盖了这个 bug；
      // LED 场景（GND 只连阴极一脚）才暴露。
      //
      // 做法：从引脚画一小段引出线（stub），标签贴在引出线末端。
      // 这也是真实原理图画单脚网络的标准习惯。
      if (net.pins.length === 0) {
        skipped.push(`网络 ${net.name} 没有引脚`);
        continue;
      }
      const p = net.pins[0]!;
      const stubWireId = stableId(`wire/${sheetKey}/${net.name}/${ni}`);
      doc.atom('WIRE', stubWireId, { locked: false, zIndex: 1 });
      wires++;

      const stub = 20; // 10 单位 = 0.1 英寸，够放一个网络标签
      doc.atom('LINE', stableId(`line/${stubWireId}/0`), {
        lineGroup: stubWireId,
        startX: p.x,
        startY: p.y,
        endX: p.x + stub,
        endY: p.y,
        ...STYLE,
      });
      segments++;

      doc.atom('ATTR', stableId(`attr/${stubWireId}/NET`), {
        parentId: stubWireId,
        key: 'NET',
        value: net.name,
        keyVisible: false,
        valueVisible: true,
        rotation: 0,
        color: null,
        fillColor: null,
        fontFamily: null,
        fontSize: null,
        underline: false,
        italic: false,
        fontWeight: null,
        align: 'LEFT_BOTTOM',
        x: p.x + stub,
        y: p.y,
        zIndex: 3,
      });
      continue;
    }

    const wireId = stableId(`wire/${sheetKey}/${net.name}/${ni}`);
    doc.atom('WIRE', wireId, { locked: false, zIndex: 1 });
    wires++;

    // 主干：取最左的引脚作为起点，水平推进到每个后续引脚
    const sorted = [...net.pins].sort((a, b) => a.x - b.x || a.y - b.y);
    const anchor = sorted[0]!;

    let segIdx = 0;
    const addSeg = (x1: number, y1: number, x2: number, y2: number): void => {
      // 零长度段无意义，跳过
      if (Math.abs(x1 - x2) < 1e-6 && Math.abs(y1 - y2) < 1e-6) return;
      doc.atom('LINE', stableId(`line/${wireId}/${segIdx++}`), {
        lineGroup: wireId,
        startX: x1,
        startY: y1,
        endX: x2,
        endY: y2,
        ...STYLE,
      });
      segments++;
    };

    // 主干：所有引脚的 y 取 anchor.y，形成水平总线
    const maxX = Math.max(...sorted.map((p) => p.x));
    const minX = Math.min(...sorted.map((p) => p.x));
    if (Math.abs(maxX - minX) > 1e-6) addSeg(minX, anchor.y, maxX, anchor.y);

    // 每个引脚向下/上接一根竖线到主干
    for (const p of sorted) {
      addSeg(p.x, anchor.y, p.x, p.y);
    }

    // 网络名
    doc.atom('ATTR', stableId(`attr/${wireId}/NET`), {
      parentId: wireId,
      key: 'NET',
      value: net.name,
      keyVisible: false,
      valueVisible: true,
      rotation: 0,
      color: null,
      fillColor: null,
      fontFamily: null,
      fontSize: null,
      underline: false,
      italic: false,
      fontWeight: null,
      align: 'LEFT_BOTTOM',
      x: minX,
      y: anchor.y,
      zIndex: 3,
    });
  }

  return { wires, segments, skipped };
}
