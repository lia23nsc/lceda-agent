import { auditBodies, type Box, type Obstacle } from './body-collision.ts';
import { outward, planNetLayout, STUB_LENGTH, type NetLayout, type Segment } from './schematic-layout.ts';
import type { PinGeometry } from './workflow.ts';

export type LayoutPin = { ref: string; geom: PinGeometry };
type LayoutNet = { name: string; pins: LayoutPin[] };
type ExistingWire = { net: string; points: Array<{ x: number; y: number }> };
type LayoutResult = { ok: true; layouts: NetLayout[] } | { ok: false; net: string };

// Start conservatively above the observed six-unit separation that allowed nets to merge.
// The editor's exported netlist remains the final connectivity check.
const CLEARANCE = 8;
const TRUNK_OFFSETS = [0, ...Array.from({ length: 12 }, (_, i) => [(i + 1) * 12, -(i + 1) * 12]).flat()];

function bounds([[x1, y1], [x2, y2]]: Segment): Box {
  return { minX: Math.min(x1, x2), maxX: Math.max(x1, x2), minY: Math.min(y1, y2), maxY: Math.max(y1, y2) };
}

function intersects(a: Box, b: Box, gap = 0): boolean {
  return a.minX <= b.maxX + gap && b.minX <= a.maxX + gap &&
    a.minY <= b.maxY + gap && b.minY <= a.maxY + gap;
}

function labelBounds(layout: NetLayout): Box | null {
  if (!layout.labelAt) return null;
  const [x, y] = layout.labelAt;
  const width = Math.max(12, layout.net.length * 6);
  return { minX: x - width / 2, maxX: x + width / 2, minY: y - 5, maxY: y + 5 };
}

function wireBounds(layout: NetLayout): Box[] {
  return [layout.trunk, ...layout.drops, layout.stub].filter((s): s is Segment => s !== null).map(bounds);
}

export function planSchematicLayout(
  nets: LayoutNet[], allPins: LayoutPin[], obstacles: Obstacle[], existing: ExistingWire[],
): LayoutResult {
  const ordered = [...nets].sort((a, b) => b.pins.length - a.pins.length || a.name.localeCompare(b.name));
  const first = planInOrder(ordered, allPins, obstacles, existing);
  if (first.ok || ordered.length < 2) return first;

  // A previous network can occupy the only route available to a more constrained one.
  // Try packing around each of the first blocked networks before returning a failure.
  const attemptedFirst = new Set<string>([ordered[0]!.name]);
  let failed = first;
  for (let attempt = 0; attempt < Math.min(8, ordered.length); attempt++) {
    const lead = ordered.find(net => net.name === failed.net && !attemptedFirst.has(net.name)) ??
      [...ordered].reverse().find(net => !attemptedFirst.has(net.name));
    if (!lead) break;
    attemptedFirst.add(lead.name);
    const candidate = planInOrder([lead, ...ordered.filter(net => net !== lead)], allPins, obstacles, existing);
    if (candidate.ok) return candidate;
    failed = candidate;
  }
  // Dense connectors sometimes need short named branches for every net because
  // a single shared trunk can cut across the other pins' only exits.
  const local = planInOrder(ordered, allPins, obstacles, existing, true);
  return local.ok ? local : failed;
}

// Every segment touching the pin must initially follow its outward axis.
export function straightExit(layout:NetLayout,pin:LayoutPin) {
  const {x,y,side}=pin.geom;
  const [dx,dy]=outward(side,1);
  let found=false;
  for (const segment of [layout.stub,layout.trunk,...layout.drops]) {
    if(!segment) continue;
    const [a,b]=segment;
    const box=bounds(segment);
    if(x<box.minX || x>box.maxX || y<box.minY || y>box.maxY) continue;
    const end=a[0]===x && a[1]===y?b:b[0]===x && b[1]===y?a:null;
    if(!end || (end[0]-x)*dy!==(end[1]-y)*dx || (end[0]-x)*dx+(end[1]-y)*dy<STUB_LENGTH) return false;
    found=true;
  }
  return found;
}

function planInOrder(
  nets: LayoutNet[], allPins: LayoutPin[], obstacles: Obstacle[], existing: ExistingWire[], localOnly = false,
): LayoutResult {
  const wires = existing.flatMap(wire => wire.points.slice(1).map((p, i) => {
    const previous = wire.points[i]!;
    return { net: wire.net, box: bounds([[previous.x, previous.y], [p.x, p.y]]) };
  }));
  const labels: Box[] = [];
  const layouts: NetLayout[] = [];
  for (const net of nets) {
    const own = new Set(net.pins.map(pin => pin.ref));
    const foreignPins = allPins.filter(pin => !own.has(pin.ref)).map(({ geom: { x, y } }) => bounds([[x, y], [x, y]]));
    const reserved = wires.filter(w => w.net !== net.name).map(w => w.box);
    const canPlace = (candidate: NetLayout, placedLabels: Box[]) => {
      const segments = wireBounds(candidate);
      const label = labelBounds(candidate);
      return net.pins.every(p=>!candidate.refs.includes(p.ref) || straightExit(candidate,p)) && segments.length > 0 &&
        segments.every(seg => !reserved.some(wire => intersects(seg, wire, CLEARANCE)) &&
          !foreignPins.some(pin => intersects(seg, pin, 1))) &&
        !auditBodies([candidate], obstacles).length &&
        (!label || ![...labels, ...placedLabels, ...obstacles].some(box => intersects(label, box)));
    };
    const candidates = TRUNK_OFFSETS.flatMap(offset => [false, true].flatMap(right =>
      [STUB_LENGTH, 35, 50].map(length => planNetLayout(net.name, net.pins, length, offset, right))));
    const trunk = localOnly && net.pins.length > 1 ? undefined : candidates.find(candidate => canPlace(candidate, []));
    let selected = trunk ? [trunk] : [];
    if (!trunk && net.pins.length > 1) {
      const localLabels: Box[] = [];
      for (const pin of net.pins) {
        const short = [20, 35, 50, 65, 80, 95, 110].map(length => planNetLayout(net.name, [pin], length))
          .find(candidate => canPlace(candidate, localLabels));
        if (!short) break;
        selected.push(short);
        const label = labelBounds(short);
        if (label) localLabels.push(label);
      }
      if (selected.length !== net.pins.length) selected = [];
    }
    if (!selected.length) return { ok: false, net: net.name };
    for (const chosen of selected) {
      layouts.push(chosen);
      const label = labelBounds(chosen);
      if (label) labels.push(label);
      wires.push(...wireBounds(chosen).map(box => ({ net: net.name, box })));
    }
  }
  return { ok: true, layouts };
}
