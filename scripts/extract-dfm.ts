/**
 * 把嘉立创工艺能力页提取成 DFM 规则表。
 *
 * 为什么不做"全自动解析"：工艺表是自然语言（"1~64层"、"0.4-4.8mm"），
 * 硬解析会把边界值猜错，而这些边界正是 DRC 的判据。所以采取两层：
 *   1. raw 快照：原文表格原样落盘，可追溯、可比对版本；
 *   2. 结构化提取：只自动提取能可靠识别的字段，其余标 needsReview 交人工确认。
 *
 * 站别必须分开：中国站 1–64 层 / 板厚 0.4–4.8mm，海外站 1–32 层 / 0.4–4.5mm，混用会误判。
 *
 * 用法：
 *   node scripts/extract-dfm.ts
 *   node scripts/extract-dfm.ts --offline     # 只用已缓存的 raw 快照
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const RAW_DIR = join(ROOT, 'rules', 'raw');
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

type Site = { id: 'cn' | 'global'; name: string; url: string; rawFile: string };

const SITES: Site[] = [
  { id: 'cn', name: '嘉立创（中国站）', url: 'https://www.jlc.com/portal/vtechnology.html', rawFile: 'jlc-cn.json' },
  {
    id: 'global',
    name: 'JLCPCB（海外站）',
    url: 'https://jlcpcb.com/capabilities/pcb-capabilities',
    rawFile: 'jlc-global.json',
  },
];

type Row = { cells: string[] };

function parseTables(html: string): Row[] {
  return [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]
    .map((m) => ({
      cells: [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((c) =>
        c[1]
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/g, ' ')
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, '&')
          .replace(/\s+/g, ' ')
          .trim(),
      ),
    }))
    .filter((r) => r.cells.filter(Boolean).length >= 2);
}

/** 从文本里抽出「数值 + 单位」范围（兼容 en dash – 与 em dash —） */
function extractRange(text: string): { min: number; max: number; unit: string } | null {
  const m = /(\d+(?:\.\d+)?)\s*(?:[-~至–—]|\bto\b)\s*(\d+(?:\.\d+)?)\s*(mm|mil|oz|层|Layers?)?/i.exec(text);
  if (!m) return null;
  const min = Number(m[1]);
  const max = Number(m[2]);
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  return { min, max, unit: m[3] ?? '' };
}

function extractSingle(text: string, unit: string): number | null {
  const m = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*${unit}`).exec(text);
  return m ? Number(m[1]) : null;
}

/** 在行里按关键词找规则 */
function findRow(rows: Row[], keywords: string[]): Row | null {
  for (const r of rows) {
    const head = r.cells[0] ?? '';
    if (keywords.some((k) => head.includes(k))) return r;
  }
  return null;
}

type Rule = {
  id: string;
  label: string;
  value: unknown;
  unit?: string;
  site: 'cn' | 'global';
  source: { url: string; row: string };
  confidence: 'parsed' | 'needsReview';
  raw: string;
};

function buildRules(site: Site, rows: Row[]): Rule[] {
  const rules: Rule[] = [];
  const push = (
    id: string,
    label: string,
    keywords: string[],
    extract: (text: string) => { value: unknown; unit?: string; confidence: Rule['confidence'] } | null,
  ) => {
    const row = findRow(rows, keywords);
    if (!row) return;
    const text = row.cells.slice(1).join(' ').trim();
    const parsed = extract(text);
    if (!parsed) {
      rules.push({
        id,
        label,
        value: null,
        site: site.id,
        source: { url: site.url, row: row.cells[0] ?? '' },
        confidence: 'needsReview',
        raw: text.slice(0, 200),
      });
      return;
    }
    rules.push({
      id,
      label,
      value: parsed.value,
      ...(parsed.unit ? { unit: parsed.unit } : {}),
      site: site.id,
      source: { url: site.url, row: row.cells[0] ?? '' },
      confidence: parsed.confidence,
      raw: text.slice(0, 200),
    });
  };

  push('layerCount', '层数', ['层数', 'Layer count'], (t) => {
    const r = extractRange(t);
    return r ? { value: { min: r.min, max: r.max }, unit: 'layers', confidence: 'parsed' } : null;
  });

  push('boardThickness', '板厚', ['板厚', 'Thickness'], (t) => {
    const r = extractRange(t);
    return r ? { value: { min: r.min, max: r.max }, unit: 'mm', confidence: 'parsed' } : null;
  });

  push('minDimension', '最小板尺寸', ['最小尺寸', 'Minimum Dimensions'], (t) => {
    const m = /(\d+(?:\.\d+)?)\s*[×x*]\s*(\d+(?:\.\d+)?)\s*mm/i.exec(t);
    return m
      ? { value: { w: Number(m[1]), h: Number(m[2]) }, unit: 'mm', confidence: 'parsed' }
      : null;
  });

  push('maxDimension', '最大板尺寸', ['最大尺寸', 'Maximum Dimensions'], (t) => {
    const m = /(\d+(?:\.\d+)?)\s*[×x*]\s*(\d+(?:\.\d+)?)\s*mm/i.exec(t);
    return m
      ? { value: { w: Number(m[1]), h: Number(m[2]) }, unit: 'mm', confidence: 'parsed' }
      : null;
  });

  push('outerCopper', '外层铜厚', ['外层铜厚', 'Outer Copper'], (t) => {
    const m = /(\d+(?:\.\d+)?)\s*oz/i.exec(t);
    return m ? { value: { maxOz: Number(m[1]) }, unit: 'oz', confidence: 'parsed' } : null;
  });

  push('impedanceTolerance', '阻抗公差', ['阻抗', 'Impedance Tolerance'], (t) => {
    const m = /±\s*(\d+(?:\.\d+)?)\s*%/i.exec(t);
    return m ? { value: Number(m[1]), unit: '%', confidence: 'parsed' } : null;
  });

  push('dimensionTolerance', '外形公差', ['外形公差', 'Dimension Tolerance'], (t) => {
    const v = extractSingle(t, 'mm');
    return v !== null ? { value: v, unit: 'mm', confidence: 'parsed' } : null;
  });

  push('minTraceWidth', '最小线宽', ['最小线宽', 'Min Trace Width'], (t) => {
    const v = extractSingle(t, 'mm');
    return v !== null ? { value: v, unit: 'mm', confidence: 'parsed' } : null;
  });

  push('minTraceSpacing', '最小线距', ['最小线距', 'Min Trace Spacing'], (t) => {
    const v = extractSingle(t, 'mm');
    return v !== null ? { value: v, unit: 'mm', confidence: 'parsed' } : null;
  });

  push('minHole', '最小孔径', ['最小孔径', 'Min Hole Size'], (t) => {
    const v = extractSingle(t, 'mm');
    return v !== null ? { value: v, unit: 'mm', confidence: 'parsed' } : null;
  });

  return rules;
}

import { requireSource } from '../src/lib/partlib/data-policy.ts';
async function fetchRows(site: Site, offline: boolean): Promise<Row[]> {
  requireSource('dfm-local');
  if (!offline) requireSource(site.id === 'cn' ? 'jlc-cn' : 'jlcpcb');
  const rawPath = join(RAW_DIR, site.rawFile);
  if (offline) {
    if (!existsSync(rawPath)) throw new Error(`离线模式缺少快照：${rawPath}`);
    return (JSON.parse(readFileSync(rawPath, 'utf-8')) as { rows: Row[] }).rows;
  }
  const res = await fetch(site.url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`${site.name} 抓取失败：HTTP ${res.status}`);
  const html = await res.text();
  const rows = parseTables(html);
  mkdirSync(RAW_DIR, { recursive: true });
  writeFileSync(
    rawPath,
    JSON.stringify({ url: site.url, fetchedAt: new Date().toISOString(), rows }, null, 2),
    'utf-8',
  );
  return rows;
}

function toYaml(site: Site, rules: Rule[]): string {
  const lines: string[] = [
    `# ${site.name} 工艺能力规则表`,
    `# 来源: ${site.url}`,
    `# 生成时间: ${new Date().toISOString()}`,
    `# 注意: confidence=needsReview 的条目需人工核对原文（原文见 raw 字段）`,
    'site: ' + site.id,
    'name: "' + site.name + '"',
    'rules:',
  ];
  for (const r of rules) {
    lines.push(`  - id: ${r.id}`);
    lines.push(`    label: ${r.label}`);
    lines.push(`    value: ${JSON.stringify(r.value)}`);
    if (r.unit) lines.push(`    unit: ${r.unit}`);
    lines.push(`    confidence: ${r.confidence}`);
    lines.push(`    sourceRow: ${JSON.stringify(r.source.row)}`);
    if (r.confidence === 'needsReview') lines.push(`    raw: ${JSON.stringify(r.raw)}`);
  }
  return lines.join('\n') + '\n';
}

async function main(): Promise<void> {
  const offline = process.argv.includes('--offline');
  let total = 0;

  for (const site of SITES) {
    try {
      const rows = await fetchRows(site, offline);
      const rules = buildRules(site, rows);
      mkdirSync(join(ROOT, 'rules'), { recursive: true });
      const yamlPath = join(ROOT, 'rules', `dfm-jlc-${site.id}.yaml`);
      writeFileSync(yamlPath, toYaml(site, rules), 'utf-8');

      const parsed = rules.filter((r) => r.confidence === 'parsed').length;
      const review = rules.filter((r) => r.confidence === 'needsReview').length;
      console.log(`▶ ${site.name}`);
      console.log(`  表格 ${rows.length} 行 → 提取 ${rules.length} 条规则（可解析 ${parsed}，待人工 ${review}）`);
      for (const r of rules) {
        const v = r.confidence === 'parsed' ? JSON.stringify(r.value) : '需人工核对';
        console.log(`    ${r.id.padEnd(20)} ${r.label.padEnd(12)} ${v}`);
      }
      console.log(`  → ${yamlPath}`);
      total += rules.length;
    } catch (err) {
      console.error(`✘ ${site.name}: ${(err as Error).message}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n共提取 ${total} 条规则。`);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
