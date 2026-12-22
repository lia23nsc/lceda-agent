/** Raw SDK observations are separate. Hidden copper is still enabled. List order is not stack order. */
export type LayerReadback = { count?: unknown; layers?: unknown; stackup?: unknown };
export type LayerEvidence = {
  layerCount: number | null;
  activeCopper: number[] | null;
  copperOrder: number[] | null;
  issue: string | null;
};

// Keep this pure and self-contained. The editor uses the same check immediately before writing.
export function analyzeLayers({ count, layers, stackup }: LayerReadback): LayerEvidence {
  const invalid = (issue: string) => ({ layerCount: null, activeCopper: null, copperOrder: null, issue });
  const copperId = (id: number) => id === 1 || id === 2 || (Number.isInteger(id) && id >= 15 && id <= 44);
  const validCount = (n: unknown): n is number => typeof n === 'number' && n >= 2 && n <= 32 && n % 2 === 0;
  if (count != null && !validCount(count)) return invalid('铜层数无效');
  let activeCopper = null;
  if (layers != null) {
    if (!Array.isArray(layers)) return invalid('铜层表无效');
    const ids = new Set<number>();
    for (const l of layers) {
      if (l?.type !== 'SIGNAL' && l?.type !== 'PLANE') {
        if (!l || copperId(l.id)) return invalid('铜层类型无效');
        continue;
      }
      if (l.layerStatus === 0) continue;
      if (![1, 2].includes(l.layerStatus) || !copperId(l.id) || ids.has(l.id) ||
          (l.id <= 2 && l.type !== 'SIGNAL')) return invalid('铜层编号、类型或状态异常');
      ids.add(l.id);
    }
    if (!ids.has(1) || !ids.has(2) || !validCount(ids.size)) return invalid('启用铜层表不完整');
    activeCopper = [...ids].sort((a,b) => a-b);
  }
  let copperOrder = null;
  if (stackup != null) {
    if (typeof stackup !== 'object' || !('layers' in stackup) || !Array.isArray(stackup.layers)) {
      return invalid('物理叠层无效');
    }
    const copper = stackup.layers.filter(l => l?.kind === 'copper').sort((a,b) => a.zIndex-b.zIndex);
    const ids: number[] = copper.map(l => l.layerId);
    if (!validCount(ids.length) || ids[0] !== 1 || ids.at(-1) !== 2 || !ids.every(copperId) ||
        new Set(ids).size !== ids.length || copper.some((l,i) => !Number.isFinite(l.zIndex) || l.zIndex === copper[i-1]?.zIndex)) {
      return invalid('物理叠层铜层顺序无效');
    }
    copperOrder = ids;
  }
  const layerCount = count ?? copperOrder?.length;
  if (!validCount(layerCount)) return invalid('无法确认铜层数');
  if ((activeCopper && activeCopper.length !== layerCount) || (copperOrder && copperOrder.length !== layerCount) ||
      (activeCopper && copperOrder && activeCopper.some(id => !copperOrder.includes(id)))) {
    return invalid('铜层数、启用层或物理叠层不一致');
  }
  return { layerCount, activeCopper, copperOrder, issue: null };
}

/** Read inside the same invoke as the operation. A missing SDK method is not a two-layer default. */
export const READ_LAYERS_JS = `await (async () => {
  const read = async fn => { try { return await fn(); } catch { return null; } };
  return {
    count: await read(() => eda.pcb_Layer.getTheNumberOfCopperLayers()),
    layers: await read(() => eda.pcb_Layer.getAllLayers()),
    stackup: await read(() => eda.pcb_Layer.getStackup()),
  };
})()`;

/** Existing reference algorithms assume both outer layers and a single through-via span. */
export function twoLayerIssue(evidence: LayerEvidence): string | null {
  return evidence.issue ?? (evidence.layerCount === 2 && evidence.activeCopper ? null : '当前操作仅支持已确认的双铜层 PCB');
}

export const TWO_LAYER_GUARD_JS = `
  const layerReadback = ${READ_LAYERS_JS};
  const layerEvidence = (${analyzeLayers.toString()})(layerReadback);
  const layerIssue = (${twoLayerIssue.toString()})(layerEvidence);
  if (layerIssue) return { ok: false, err: layerIssue, reason: layerIssue, layerIssue };
`;
