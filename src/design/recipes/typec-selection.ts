import { invoke } from '../../lceda/cli.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const AUTO_ID = 'rules:usb-c-select/v1';
const ldoQuery = 'MCP1700T-3302';
export function validLdoPins(pins:string[]) {
  return /^1=(GND|VSS),2=(VOUT|OUT),3=(VIN|IN)$/.test([...pins].sort().join(',').toUpperCase());
}
export const queries = ['TYPE-C-SMD_TYPE-C-6P', '5.1k 0603', '2.54-1*2','0603 红光','1k 0603 1%','0603X7R160','CL10B105K','0603B105K','0603X7R105'];
export type Candidate = {
  code: string; name: string; footprint: string; description: string;
  voltage: string; pins: string[]; query: string;
};

export function classify(c: Candidate) {
  if (!/^C[1-9]\d+$/.test(c.code) || !c.name || !c.description) return 'missing-data';
  const pins = [...c.pins].sort().join(',');
  if (c.query===ldoQuery && /^MCP1700T?-3302E\/TT$/i.test(c.name) &&
      /^SOT-23(?:-3)?(?:_|$)/.test(c.footprint) && validLdoPins(c.pins) &&
      ['工作电压:6V;','输出电压:3.3V;','输出电流:250mA;','输出类型:固定;'].every(field=>c.description.includes(field))) return 'ldo';
  if (c.query === queries[0]) {
    if (!/^TYPE-C-SMD_TYPE-C-6P/.test(c.footprint) || !c.description.includes('公母:母;') ||
        !c.description.includes('触点数量:6P;') || !/^\d+V$/.test(c.voltage) ||
        parseInt(c.voltage) < 5) return 'usb-spec';
    return /^(7=EH,)?A12=GND,A5=CC1,A9=VBUS,B12=GND,B5=CC2,B9=VBUS$/.test(pins) ? 'usb' : 'usb-pins';
  }
  if (c.query===queries[3] && /^LED0603-/.test(c.footprint) &&
      c.description.includes('发光颜色:红色;正向压降(Vf):2V;功率:60mW;正向电流:20mA;') &&
      ['1=+,2=-','1=-,2=+'].includes(pins)) return 'led';
  if (pins !== '1=1,2=2') return 'two-pins-required';
  if (queries.slice(5).includes(c.query) && c.footprint==='C0603' &&
      /(?:^|;)容值:1[uμµ]F;/.test(c.description) &&
      /(?:^|;)额定电压:16V;/.test(c.description) && (!c.voltage || c.voltage==='16V') &&
      /(?:^|;)(?:温度系数|材质\(温度系数\)):X7R(?:;|$)/.test(c.description)) return 'filterCap';
  if (c.query===queries[4] && c.footprint==='R0603' &&
      /(?:^|;)阻值:1kΩ;精度:±(?:1|0\.(?:1|25|5))%;功率:(?:62\.5|100)mW;/.test(c.description)) return 'limit';
  if (c.query === queries[1] && c.footprint === 'R0603' &&
      /(?:^|;)阻值:5\.1kΩ;/.test(c.description) && /精度:±(?:1|0\.1)%;/.test(c.description) &&
      /5\.1k/i.test(c.name)) return 'resistor';
  if (c.query === queries[2] && /^HDR-TH_2P-P2\.54-V-M/.test(c.footprint) &&
      c.description.includes('插针结构:1x2P;') && c.description.includes('间距:2.54mm;')) return 'output';
  return 'parameter-mismatch';
}

export function choose(rows: Candidate[], indicator=false, filterCap=false, regulated=false, dual=false) {
  const pick = (role: string) => {
    const hits = rows.filter(c => classify(c) === role);
    // Prefer standard thick film and compact library footprint names, then stable supplier ID.
    const rank = (c: Candidate) => role === 'resistor' ? Number(!c.description.includes('厚膜电阻')) : c.footprint.length;
    hits.sort((a,b) => rank(a)-rank(b) || a.code.localeCompare(b.code));
    if (!hits.length) throw new Error('No verified candidate for ' + role);
    return hits[0]!.code;
  };
  const usb = pick('usb'), cc1 = pick('resistor'), output = pick('output');
  if (new Set([usb,cc1,output]).size !== 3) throw new Error('Conflicting roles');
  const base = { usb, cc1, cc2: cc1, output };
  if (regulated) {
    const cap=pick('filterCap');
    const parts={...base,...(indicator?{limit:pick('limit'),led:pick('led')}:{}),filterCap:cap,ldo:pick('ldo'),outCap:cap};
    if (new Set(Object.values(parts)).size!==(indicator?7:5)) throw Error('Conflicting regulator parts');
    return dual?{...parts,aux:output}:parts;
  }
  const selected = filterCap ? {...base,filterCap:pick('filterCap')} : base;
  if (new Set(Object.values(selected)).size!==3+Number(filterCap)) throw Error('Conflicting capacitor');
  if (!indicator) return selected;
  const parts = {...selected,limit:pick('limit'),led:pick('led')};
  if (new Set(Object.values(parts)).size!==5+Number(filterCap)) throw Error('Conflicting indicator parts');
  return parts;
}

export function replayCandidates(rows:Candidate[]) {
  const roles = new Set(['usb','resistor','output','limit','led','filterCap','ldo']);
  return rows.filter(row=>roles.has(classify(row))).map(({code,name,footprint,description,voltage,pins,query})=>
    ({code,name,footprint,description,voltage,pins,query}));
}

export async function discover(sessionId: string, dir: string, indicator=false, filterCap=false, regulated=false, dual=false) {
  const result = await invoke<Candidate[]>(sessionId, `
    const rows = [];
    for (const query of ${JSON.stringify(queries.filter((_,i)=>i<3 || (i>=5 ? filterCap || regulated : indicator)).concat(regulated?[ldoQuery]:[]))}) {
      for (const d of (await eda.lib_Device.search(query) || []).slice(0,10)) {
        const p = d.otherProperty || {};
        if (p.Supplier !== 'LCSC' || !d.supplierId) continue;
        const pins = {};
        try {
          if (d.footprintUuid && d.symbolUuid && d.description &&
              /^(TYPE-C-SMD_TYPE-C-6P|HDR-TH_2P-P2[.]54-V-M|R0603|C0603|SOT-23|LED0603-)/.test(d.footprintName)) {
            const source = await eda.lib_Symbol.getDocumentSource(d.symbolUuid,d.libraryUuid);
            for (const line of source.split('\\n')) {
              if (!/Pin Number|Pin Name/.test(line)) continue;
              const a = JSON.parse(line.trim().split('||')[1].slice(0,-1));
              (pins[a.parentId] ||= {})[a.key] = a.value;
            }
          }
        } catch { continue; }
        rows.push({ query, code:d.supplierId, name:d.name, description:d.description || '',
          voltage:p['Voltage Rating'] || '', footprint:d.footprintName || '',
          pins:Object.values(pins).map(a=>a['Pin Number']+'='+a['Pin Name']) });
      }
    }
    return rows;
  `);
  if (!result.ok || !result.value) throw new Error('Library search failed');
  const selected = choose(result.value,indicator,filterCap,regulated,dual);
  const rows = replayCandidates(result.value);
  writeFileSync(join(dir,'candidates.json'), JSON.stringify(rows,null,2), {flag:'wx',mode:0o600});
  return selected;
}

export function replaySelection(dir: string, indicator=false, filterCap=false, regulated=false, dual=false) {
  return choose(JSON.parse(readFileSync(join(dir,'candidates.json'),'utf8')),indicator,filterCap,regulated,dual);
}
