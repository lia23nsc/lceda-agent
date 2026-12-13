import { invoke } from './cli.ts';

export type PinNet = { name: string; pins: string[] };

/**
 * 解析 Protel2 格式网表，得到「网络名 → [位号.引脚]」。
 *
 * 格式（官方 sch_ManufactureData.getNetlistFile 的输出）：
 *   PROTEL NETLIST 2.0
 *   [
 *   DESIGNATOR
 *   K1
 *   ...器件属性...
 *   ]
 *   (
 *   VIN
 *   K1-1 KTM1301SB-ST3-1 Input
 *   C1-1 CC0603KRX7R9BB104-1 Passive
 *   )
 *
 * 每行取「位号-引脚号」，位号是编辑器认的（不是模型猜的 U1/K1 之别）。
 */
export function parseProtelNetlist(text: string): Array<{ name: string; pins: string[] }> {
  const nets: Array<{ name: string; pins: string[] }> = [];
  // 按 "( " 开头切块
  const blocks = text.split(/\(\s*\r?\n/);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const name = lines[0].replace(/\)$/, "").trim();
    if (!name || /^PROTEL|^DESIGNATOR|^\[/.test(name)) continue;
    const pins: string[] = [];
    for (const ln of lines.slice(1)) {
      const m = ln.match(/^([A-Za-z0-9_]+)-(\S+)/);
      if (m) pins.push(m[1] + '.' + m[2]);
    }
    if (pins.length > 0) nets.push({ name, pins });
  }
  return nets;
}

export function comparePinNets(expected: PinNet[], observed: PinNet[]): string[] {
  const group = (nets: PinNet[]) => {
    const byNet = new Map<string, Set<string>>();
    const byPin = new Map<string, Set<string>>();
    for (const { name, pins } of nets) {
      const members = byNet.get(name) ?? new Set<string>();
      byNet.set(name, members);
      for (const pin of pins) {
        members.add(pin);
        const owners = byPin.get(pin) ?? new Set<string>();
        owners.add(name);
        byPin.set(pin, owners);
      }
    }
    return { byNet, byPin };
  };
  const want = group(expected);
  const got = group(observed);
  const issues: string[] = [];
  for (const [name, pins] of want.byNet) {
    const actual = got.byNet.get(name);
    if (!actual) issues.push('缺少网络 ' + name);
    for (const pin of pins) {
      const owners = got.byPin.get(pin);
      if (want.byPin.get(pin)!.size !== 1) issues.push(pin + ' 在声明中属于多个网络');
      if (!owners?.has(name) || owners.size !== 1) {
        issues.push(pin + ' 应属 ' + name + '，实际为 ' + ([...(owners ?? [])].join('/') || '无'));
      }
    }
    for (const pin of actual ?? []) {
      if (!pins.has(pin)) issues.push(name + ' 多接了 ' + pin);
    }
  }
  return [...new Set(issues)];
}

/** 独立读取编辑器生成的网表，读取失败与空网表分别表示。 */
export async function readSchematicNetlist(
  sessionId: string, cliPath: string, pageUuid: string | undefined,
): Promise<PinNet[] | null> {
  if (!pageUuid) return null;
  const result = await invoke<{ raw: string }>(sessionId, `
    const pageUuid = ${JSON.stringify(pageUuid)};
    await eda.dmt_EditorControl.openDocument(pageUuid);
    const ready = await eda.dmt_EditorControl.waitForDocumentReady(pageUuid, 20000);
    if (!ready) return null;
    await eda.sch_Document.waitForAllDocsConsistent();
    await eda.sch_Document.save();
    const file = await eda.sch_ManufactureData.getNetlistFile('verify', 'Protel2');
    return { raw: await file.text() };
  `, { cliPath, timeoutMs: 90000 }).catch(() => null);
  const raw = result?.ok ? result.value?.raw : undefined;
  return typeof raw === 'string' && /^\s*PROTEL NETLIST 2\.0\b/i.test(raw) ? parseProtelNetlist(raw) : null;
}
