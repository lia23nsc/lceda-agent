/* 自检：外链 / 数据等价 / 渲染计数（v1 六视图 + v2 审查视图）

   注意：这里永远以 examples/report-data/demo.json 为基准，不受 WISH_REPORT_DATA 影响。
   如果 report.html 是用 WISH_REPORT_DATA 生成的（数据源不是 demo.json），第 2 节会失败并提示重跑 build。
*/
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(here, '..');
const repo = path.resolve(uiDir, '..');
const html = fs.readFileSync(path.join(uiDir, 'report.html'), 'utf8');
const mockPath = path.join(repo, 'examples', 'report-data', 'demo.json');
const mock = JSON.parse(fs.readFileSync(mockPath, 'utf8'));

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
if (k1 !== k2) {
  P('  提示: report.html 的数据源不是 demo.json（可能用了 WISH_REPORT_DATA）。');
  P('        要跑这份自检请不带变量执行: node ui/_src/build.mjs');
}
check(k1 === k2, '顶层 key 完全一致');
const deepEqual = JSON.stringify(parsed) === JSON.stringify(mock);
if (!deepEqual) {
  P('  提示: report.html 的内联数据 ≠ examples/report-data/demo.json。');
  P('        如果刚才用 WISH_REPORT_DATA 构建过，这是预期结果；跑自检请不带变量重跑: node ui/_src/build.mjs');
}
check(deepEqual, '深度等价（逐字节 JSON 相同）');
check(parsed.meta.schema === 'wish-report/v2', 'meta.schema = wish-report/v2');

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
const sReview = V.review();
const sDiff = V.diff();
const sArt = V.artifacts();
const rv = mock.review;

const slots = count(sSelect, 'data-slot-card=');
const layers = count(sVerify, 'data-layer=');
const locks = count(sDiff, 'data-lock=');
const atoms = count(sDiff, 'data-atom=');
const arts = count(sArt, 'data-artifact=');
P(`  选型槽位 data-slot-card  : ${slots}`);
P(`  校验层   data-layer      : ${layers}`);
P(`  锁定约束 data-lock       : ${locks}`);
P(`  变更原子 data-atom       : ${atoms}`);
P(`  产物文件 data-artifact   : ${arts}`);
check(slots === 3, '3 个选型槽位');
check(layers === 6, '6 个校验层');
check(locks === 5, '5 条锁定约束');
check(atoms === 6, '6 条变更原子');
check(arts === 5, '5 个产物文件');

/* ---- v2 审查视图 ---- */
const zones = count(sReview, 'data-zone=');
const mustFix = count(sReview, 'data-mustfix=');
const blocked = count(sReview, 'data-blocked=');
const checks = count(sReview, 'data-check=');
const issues = count(sReview, 'data-issue=');
const skipped = count(sReview, 'data-skipped=');
const checkedItems = count(sReview, 'data-checked=');
const pcbStats = count(sReview, 'data-pcb-stat=');
const shots = count(sReview, 'data-shot=');
const notes = count(sReview, 'data-note=');
const designs = count(sReview, 'data-designator=');

const expectIssues = rv.schematic.erc.issues.length + rv.pcbDrc.issues.length + rv.dfm.issues.length;
const expectSkipped = rv.pcbDrc.skipped.length + rv.dfm.skipped.length;

P(`  审查分区 data-zone       : ${zones}`);
P(`  可修项   data-mustfix    : ${mustFix}  (mock ${rv.mustFix.length})`);
P(`  限制项   data-blocked    : ${blocked}  (mock ${rv.blocked.length})`);
P(`  检查块   data-check      : ${checks}`);
P(`  issue    data-issue      : ${issues}  (mock ${expectIssues})`);
P(`  未检查   data-skipped    : ${skipped}  (mock ${expectSkipped})`);
P(`  已检查   data-checked    : ${checkedItems}  (mock ${rv.dfm.checked.length})`);
P(`  PCB 读数 data-pcb-stat   : ${pcbStats}`);
P(`  截图     data-shot       : ${shots}  (mock ${mock.shots.length})`);
P(`  备注     data-note       : ${notes}  (mock ${rv.notes.length})`);
check(zones === 2, '可修 / 环境限制 两个分区都渲染');
check(mustFix === rv.mustFix.length, 'mustFix 条数 = 数据条数');
check(blocked === rv.blocked.length, 'blocked 条数 = 数据条数');
check(checks === 3, 'ERC / PCB DRC / DFM 三块都渲染');
check(issues === expectIssues, 'issue 总数 = 三块 issues 之和');
check(skipped === expectSkipped, 'skipped 全部显式列出（一条不漏）');
check(checkedItems === rv.dfm.checked.length, 'dfm.checked 全部列出');
check(pcbStats === 4, 'PCB 读数 4 项（元件 / 焊盘 / 板框 / 飞线）');
check(designs === mock.pcb.designators.length, 'PCB 位号全部列出');
check(shots === mock.shots.length, '截图张数 = 数据条数');
check(notes === rv.notes.length, '备注条数 = 数据条数');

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

/* ---- v2 审查视图的语义 ---- */
check(/data-verdict="warn"/.test(sReview) && /class="panel tick vcard v-warn/.test(sReview), 'verdict=warn 用状态色（琥珀）');
check(/data-zone="mustfix"/.test(sReview) && /data-zone="blocked"/.test(sReview), 'mustFix / blocked 是独立分区');
check(sReview.includes('可修（按提示修改后重跑）'), '可修分区标题说清"改完重跑"');
check(sReview.includes('环境限制（重画无用，需换环境或人工处理）'), 'blocked 分区标题说清"重画无用"');
check(sReview.includes('为什么改不了') && sReview.includes(rv.blocked[0].reason), 'blocked 醒目展示 reason 原文');
check(sReview.includes(rv.mustFix[0].fixHint) && sReview.includes('FIX →'), 'mustFix 列出 fixHint');
check(!sReview.includes(rv.blocked[0].reason.slice(0, 8) + '…'), 'reason 不被截断');
check(sReview.includes('跳过 ≠ 通过'), 'skipped 标明"没检查 ≠ 通过"');
check(sReview.includes(rv.pcbDrc.skipped[0]) && sReview.includes(rv.dfm.skipped[1]), '两块 skipped 原文都列出');
check(/data-pcb-warn="no-outline"/.test(sReview) && sReview.includes('Gerber 缺外形层'), 'hasOutline=false → 无法下单告警');
check(/data-pcb-outline="0"/.test(sReview), 'PCB 板框读数取自数据');
check(/<img src="data:image\/png;base64,/.test(sReview), '截图用内联 data URI 直接 <img>');
check(!/src="https?:/.test(sReview), '截图区块零外链');
check(sReview.includes(rv.schematic.erc.errors + ' error'), 'ERC error 计数来自数据');

P('\n=== 5. 健壮性 ===');
const all = [ov, V.spec(), sSelect, sVerify, sReview, sDiff, sArt].join('');
/* "undefined" 只在数据原文里出现（本 demo 的 blocked.reason 引用了 createPolygon 返回 undefined），
   渲染层多吐出一次就说明模板里漏了字段 */
const occ = (s, n) => s.split(n).length - 1;
const undefData = occ(JSON.stringify(mock), 'undefined');
const undefView = occ(all, 'undefined');
P(`  undefined 出现次数: 视图 ${undefView} / 数据 ${undefData}`);
check(undefView === undefData, 'undefined 不超出数据原文（无模板漏字段）');
check(!/NaN/.test(all), '无 NaN 文本');
check(/data-copy="wish gen --spec spec.json --seed 42 --out \."/.test(sArt), '复现命令注入按钮');
check(app.shell('select').includes('data-nav="select"'), '外壳导航渲染');
check(app.shell('select').includes('aria-current="page"'), '当前视图高亮');
check(!/url\((?!#)/.test(html.match(/<style>[\s\S]*?<\/style>/)[0]), 'CSS 无远程 url()');
check(ctx.window.__WISH_APP__.data === parsed, '渲染层直接读同一份数据对象');

/* 已选视图到审查视图的可达性 */
check(app.nav().length === 7 && app.nav().some((n) => n.k === 'review'), 'v2 数据存在 → 导航 7 项含审查');
check(app.shell('review').includes('aria-current="page"'), '审查视图可路由并高亮');

/* 截图缺失 → 区块整体隐藏，不留空框 */
const keepShots = parsed.shots;
parsed.shots = [];
const noShots = V.review();
parsed.shots = keepShots;
check(!/data-shot=/.test(noShots) && !/data-shots=/.test(noShots), '无 shots → 截图区块整体隐藏');
check(/data-pcb-warn=/.test(noShots), '隐藏截图不影响 PCB 告警块');

/* v2 字段全缺 → 退化成纯 v1 报告：导航 6 项、审查视图不可达 */
const keep = { review: parsed.review, pcb: parsed.pcb, shots: parsed.shots };
delete parsed.review; delete parsed.pcb; delete parsed.shots;
const nav6 = app.nav().length;
const shell6 = app.shell('overview');
const route6 = app.route().key;
const rvEmpty = V.review();
parsed.review = keep.review; parsed.pcb = keep.pcb; parsed.shots = keep.shots;
check(nav6 === 6 && !shell6.includes('data-nav="review"'), 'v2 全缺 → 导航 6 项、无审查入口');
check(route6 === 'overview', 'v2 全缺 → #/review 回落到概览');
check(!/data-zone/.test(rvEmpty) && !/data-check=/.test(rvEmpty) && !/data-shot=/.test(rvEmpty), 'v2 全缺 → 审查视图无任何区块');
check(app.nav().length === 7, '恢复 v2 后导航回到 7 项');

/* 局部缺失：只有 pcb，没有 review / shots */
delete parsed.review; delete parsed.shots;
const pcbOnly = V.review();
parsed.review = keep.review; parsed.shots = keep.shots;
check(/data-check=/.test(pcbOnly) === false && /data-pcb-stat=/.test(pcbOnly), '只有 pcb 时只渲染 PCB 块');

P(`\n${allPass ? '全部通过' : '存在失败项'}\n`);
process.exit(allPass ? 0 : 1);