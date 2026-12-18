/**
 * 从立创开源广场（oshwhub.com）采集公开项目元数据，用于「需求侧」学习。
 *
 * 能力边界（实测，不夸大）：
 *   ✅ 首页 SSR 里的推荐项目卡片（含 projectid、名称、点赞/收藏/浏览数）
 *   ✅ 单项目 API：`GET /api/project/{uuid}`（名称/简介/标签/统计/许可证/作者）
 *   ❌ 列表/搜索 API：返回 code 104001（需签名）
 *   ❌ 工程源文件（.epro2/.epru）与 BOM：需登录与项目授权
 *
 * 因此这个采集器学到的是「什么样的项目受欢迎、用了哪些功能关键词」，
 * 不是电路本身。器件与符号/封装一律以嘉立创官方库为准（见 partlib/lcsc.ts）。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const OUT_DIR = join(ROOT, 'knowledge');
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export type ProjectMeta = {
  uuid: string;
  name: string;
  introduction: string;
  path: string;
  license: string;
  author: string;
  counts: { views: number; star: number; like: number; fork: number };
  comments: number;
  tags: string[];
  createdAt?: string;
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

import { requireSource } from '../src/lib/partlib/data-policy.ts';
async function fetchText(url: string): Promise<string> {
  requireSource('oshwhub');
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  return res.text();
}

/** 从首页 SSR 里解析推荐项目卡片 */
export async function listHomepageProjects(): Promise<Array<{ uuid: string; name: string }>> {
  const html = await fetchText('https://oshwhub.com/');
  const out: Array<{ uuid: string; name: string }> = [];
  for (const m of html.matchAll(/data-expose-custom="([^"]+)"/g)) {
    try {
      const parsed = JSON.parse(m[1]!.replace(/&quot;/g, '"')) as {
        event_detail?: { projectname?: string; projectid?: string };
      };
      const name = parsed.event_detail?.projectname;
      const uuid = parsed.event_detail?.projectid;
      if (name && uuid && !out.some((p) => p.uuid === uuid)) out.push({ uuid, name });
    } catch {
      // 忽略解析失败的卡片
    }
  }
  return out;
}

/** 单项目详情 */
export async function fetchProject(uuid: string): Promise<ProjectMeta | null> {
  requireSource('oshwhub');
  const res = await fetch(`https://oshwhub.com/api/project/${uuid}`, { headers: { 'User-Agent': UA } });
  if (!res.ok) return null;
  const data = (await res.json()) as {
    success?: boolean;
    result?: {
      uuid?: string;
      name?: string;
      introduction?: string;
      path?: string;
      license?: string;
      creator?: { nickname?: string };
      owner?: { nickname?: string };
      count?: { views?: number; star?: number; like?: number; fork?: number };
      comments_count?: number;
      project_tags?: string[];
      created_at?: string;
    };
  };
  if (!data.success || !data.result) return null;
  const r = data.result;
  return {
    uuid: r.uuid ?? uuid,
    name: r.name ?? '',
    introduction: (r.introduction ?? '').replace(/\s+/g, ' ').trim(),
    path: r.path ?? '',
    license: r.license ?? '',
    author: r.owner?.nickname ?? r.creator?.nickname ?? '',
    counts: {
      views: r.count?.views ?? 0,
      star: r.count?.star ?? 0,
      like: r.count?.like ?? 0,
      fork: r.count?.fork ?? 0,
    },
    comments: r.comments_count ?? 0,
    tags: r.project_tags ?? [],
    ...(r.created_at ? { createdAt: r.created_at } : {}),
  };
}

/** 从标题与简介里抽取功能/技术关键词（用作需求模板素材） */
const KEYWORDS = [
  'ESP32', 'ESP8266', 'STM32', 'GD32', 'CH32', 'RP2040', 'RK3588', 'RK3566', '全志', '沁恒',
  'USB-C', 'Type-C', 'PD', '锂电池', '充电', '无线充', '电源', 'DCDC', 'LDO', '升降压',
  '蓝牙', 'BLE', 'WiFi', 'WIFI', 'LoRa', 'Zigbee', '2.4G', 'NFC', 'RFID',
  '电机', '无刷', 'FOC', '步进', '舵机', '驱动',
  '屏幕', 'LCD', 'OLED', 'TFT', '墨水屏', '触摸',
  '传感器', '温湿度', '气压', 'IMU', '陀螺仪', '加速度',
  '音频', '功放', '麦克风', '喇叭',
  '摄像头', 'MIPI', 'HDMI', '以太网', 'POE', 'CAN', 'RS485', 'RS232',
  '开发板', '核心板', '扩展板', '模块', '测试板', '下载器', '编程器',
];

export function extractKeywords(text: string): string[] {
  const upper = text.toUpperCase();
  return KEYWORDS.filter((k) => upper.includes(k.toUpperCase()));
}

async function main(): Promise<void> {
  console.log('▶ 采集立创开源广场首页推荐项目');
  const listed = await listHomepageProjects();
  console.log(`  首页卡片 ${listed.length} 个`);

  const projects: ProjectMeta[] = [];
  for (const item of listed) {
    await sleep(700);
    try {
      const meta = await fetchProject(item.uuid);
      if (meta) {
        meta.tags = extractKeywords(`${meta.name} ${meta.introduction}`);
        projects.push(meta);
        console.log(`  ✔ ${meta.name.slice(0, 30).padEnd(32)} 赞${String(meta.counts.like).padStart(4)} 藏${String(meta.counts.star).padStart(4)} 览${String(meta.counts.views).padStart(6)}`);
      }
    } catch (err) {
      console.log(`  ✘ ${item.name}: ${(err as Error).message}`);
    }
  }

  // 关键词频次
  const freq: Record<string, number> = {};
  for (const p of projects) for (const t of p.tags) freq[t] = (freq[t] ?? 0) + 1;
  const topKeywords = Object.entries(freq).sort((a, b) => b[1] - a[1]);

  const report = {
    source: 'https://oshwhub.com/',
    fetchedAt: new Date().toISOString(),
    note: '仅含公开元数据（名称/简介/统计/关键词）；不含原理图、PCB、BOM——那些需登录与项目授权。器件以嘉立创官方库为准。',
    projectCount: projects.length,
    projects,
    keywordFrequency: Object.fromEntries(topKeywords),
  };

  mkdirSync(OUT_DIR, { recursive: true });
  const outPath = join(OUT_DIR, 'oshwhub-projects.json');
  writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf-8');

  console.log(`\n▶ 高频功能关键词`);
  for (const [k, v] of topKeywords.slice(0, 15)) console.log(`  ${k.padEnd(12)} ${v}`);
  console.log(`\n已写出: ${outPath}`);
  console.log('注意：这里学到的是「需求与品类偏好」，电路与器件一律另走官方库。');
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
