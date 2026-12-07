/* 自检：外链 / 数据等价 / 渲染计数 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(here, '..');
const repo = path.resolve(uiDir, '..');
const html = fs.readFileSync(path.join(uiDir, 'report.html'), 'utf8');
const mock = JSON.parse(fs.readFileSync(path.join(repo, 'examples', 'report-data', 'demo.json'), 'utf8'));

const P = (s) => console.log(s);
const ok = (cond, msg) => { P(`${cond ? '  PASS' : '  FAIL'}  ${msg}`); return !!cond; };
let allPass = true;
const check = (cond, msg) => { allPass = ok(cond, msg) && allPass; };

P('\n=== 1. 外链 ===');
const links = html.match(/https?:\/\/[^"'\s)]+/g) || [];
P(`  外链数量: ${links.length}`);
if (links.length) P('  ' + links.slice(0, 10).join('\n  '));
check(links.length === 0, '0 个 http(s) 链接');
const tags = html.match(/<(?:link|script)[^>]*(?:src|href)=/gi) || [];
check(tags.length === 0, '无 <script src> / <link href>');

P('\n=== 2. window.__WISH__ ===');
const m = html.match(/window\.__WISH__\s*=\s*([\s\S]*?);\s*<\/script>/);
check(!!m, 'window.__WISH__ 赋值存在');
const parsed = JSON.parse(m[1]);
const k1 = Object.keys(mock).sort().join(',');
const k2 = Object.keys(parsed).sort().join(',');
P(`  mock keys : ${k1}`);
P(`  html keys : ${k2}`);
check(k1 === k2, '顶层 key 完全一致');
check(JSON.stringify(parsed) === JSON.stringify(mock), '深度等价（逐字节 JSON 相同）');

P('\n=== 3. 渲染计数 ===');
const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
const jsSrc = blocks[blocks.length - 1];
check(blocks.length === 2, `内联 script 块 ${blocks.length} 个（数据 + 应用）`);
const ctx = { window: { __WISH__: parsed }, document: {}, console };
vm.createContext(ctx);
vm.runInContext(jsSrc, ctx);
const app = ctx.window.__WISH_APP__;
check(!!app, '__WISH_APP__ 已导出');
const V = app.views;
const count = (s, needle) => s.split(needle).length - 1;

const sSelect = V.select();
const sVerify = V.verify('');
const sDiff = V.diff();
const sArt = V.artifacts();

const slots = count(sSelect, 'data-slot-card=');
const layers = count(sVerify, 'data-layer=');
const locks = count(sDiff, 'data-lock=');
const atoms = count(sDiff, 'data-atom=');
const arts = count(sArt, 'data-artifact=');
P(`  选型槽位 data-slot-card : ${slots}`);
P(`  校验层   data-layer     : ${layers}`);
P(`  锁定约束 data-lock      : ${locks}`);
P(`  变更原子 data-atom      : ${atoms}`);
P(`  产物文件 data-artifact  : ${arts}`);
check(slots === 3, '3 个选型槽位');
check(layers === 6, '6 个校验层');
check(locks === 5, '5 条锁定约束');
check(atoms === 6, '6 条变更原子');
check(arts === 5, '5 个产物文件');

P('\n=== 4. 关键内容抽查 ===');
check(/class="layer s-fail" data-layer="erc" open/.test(sVerify), '失败层（erc）默认展开');
check(sVerify.includes('ERC_UNDRIVEN_INPUT'), '诊断 code 渲染');
check(sVerify.includes('4.7k'), 'fixHint 渲染');
check(sDiff.includes('zero-n">0<'), 'untouchedAtomCount = 0 大字渲染');
check(sDiff.includes('零 diff'), '零 diff 结论文案');
check(/lock hard/.test(sDiff) && sDiff.includes('touched: false'), 'hard 约束 + touched: false');
check(sSelect.includes('帕累托前沿') && sSelect.includes('预算 ¥8.00'), '散点图 + 预算墙');
const circles = count(sSelect, '<circle');
check(circles >= 9, `散点气泡数 ${circles} ≥ 9`);
check(sSelect.includes('STM32F030F4P6') && sSelect.includes('12%'), '前沿点标签数据');
check(/<svg class="plot"/.test(sSelect), '内联 SVG 散点');
check(/<title>/.test(sSelect), '原生 title 悬停提示');
const ov = V.overview();
check(ov.includes('13.84') && ov.includes('15.00'), '成本卡片 13.84 / 15');
check(count(ov, 'class="gate s-') === 6, '概览门禁条 6 段');
check(ov.includes('USB-C 桌面氛围灯'), '工程名');

P('\n=== 5. 健壮性 ===');
const all = [ov, V.spec(), sSelect, sVerify, sDiff, sArt].join('');
check(!/undefined/.test(all), '无 undefined 文本');
check(!/NaN/.test(all), '无 NaN 文本');
check(/data-copy="wish gen --spec spec.json --seed 42 --out \."/.test(sArt), '复现命令注入按钮');
check(app.shell('select').includes('data-nav="select"'), '外壳导航渲染');
check(app.shell('select').includes('aria-current="page"'), '当前视图高亮');
check(!/url\((?!#)/.test(html.match(/<style>[\s\S]*?<\/style>/)[0]), 'CSS 无远程 url()');
check(ctx.window.__WISH_APP__.data === parsed, '渲染层直接读同一份数据对象');

P(`\n${allPass ? '全部通过' : '存在失败项'}\n`);
process.exit(allPass ? 0 : 1);
