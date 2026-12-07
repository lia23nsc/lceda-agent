/**
 * 位号前缀：按器件类别取标准前缀。
 *
 * **两条路径必须共用这一份**。之前 B 路径（wish_gen_schematic）改好了，
 * A 路径（eda_place）却还在取「编辑器给的初始位号」的字母部分——
 * 而编辑器对所有器件都给 `U?`，于是 A 路径永远是 U1/U2/U3，
 * 电容电阻全叫 U，没法按位号找料，也没法用位号做增量修改。
 */

/** 标准前缀 */
export function refdesPrefix(category: string, modelOrTitle = ''): string {
  const cat = (category ?? '').toLowerCase();
  if (cat === 'resistor') return 'R';
  if (cat === 'capacitor') return 'C';
  if (cat === 'led' || cat === 'diode') return 'D';
  if (cat === 'bjt' || cat === 'mosfet') return 'Q';
  if (cat === 'crystal' || cat === 'oscillator') return 'Y';
  if (cat === 'inductor' || cat === 'ferrite') return 'L';
  if (cat === 'connector' || cat === 'usb') return 'J';
  if (cat === 'switch') return 'SW';
  if (cat === 'ldo' || cat === 'dcdc' || cat === 'mcu' || cat === 'ic') return 'U';
  // 池里查不到类别时（比如立创自编码器件 C99000xxxxx），按型号/标题关键词兜底，
  // 直接取首字母会得到 I1/C1 这种不规范位号
  const t = (modelOrTitle ?? '').toUpperCase();
  if (/LDO|REGULATOR|CONVERTER|MCU|CHIP|SENSOR|DRIVER|AMPLIFIER|OPAMP|LOGIC/.test(t)) return 'U';
  if (/CONN|HEADER|USB|SOCKET|TERMINAL/.test(t)) return 'J';
  if (/CRYSTAL|OSCILLATOR|XTAL/.test(t)) return 'Y';
  if (/INDUCTOR|FERRITE/.test(t)) return 'L';
  if (/CAP|MLCC|CERAMIC/.test(t)) return 'C';
  if (/RES|OHM/.test(t)) return 'R';
  // 兜底绝不拿 C 码当型号：C9900012741 的首字母 C 会被当成"电容"，
  // 于是 LDO 被标成 C1、电阻被标成 C2 —— 实测踩过。
  if (/^C\d+$/i.test((modelOrTitle ?? '').trim())) return 'U';
  const m = (modelOrTitle ?? '').match(/^[A-Za-z]+/);
  return (m?.[0]?.slice(0, 1) ?? 'U').toUpperCase();
}

/**
 * 在同前缀的已用位号里找下一个可用编号。
 *
 * 不能简单用「已放置器件总数 + 1」：那样已有一个电阻再去放电容会得到 C2，
 * 跳号而且容易撞。
 */
export function nextDesignator(prefix: string, used: Iterable<string>): string {
  const taken = new Set<string>();
  const p = prefix.toUpperCase();
  for (const d of used) {
    const s = String(d ?? '').toUpperCase();
    if (s.startsWith(p) && /^\d+$/.test(s.slice(p.length))) taken.add(s.slice(p.length));
  }
  let n = 1;
  while (taken.has(String(n))) n++;
  return `${prefix}${n}`;
}