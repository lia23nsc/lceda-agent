/* 交互自检：无头 Edge + CDP（路由 / 折叠 / 复制 / 快捷键 / 数据驱动 / v2 审查视图）

   修过的两个坑：
   1) 旧版用 j.find(t => t.type === 'page') 抓"第一个页面"，但 Edge 启动时会先开一个
      edge://sync-confirmation-dialog/ 页面（不是 report.html），结果所有断言跑在对话框上：
      __WISH_APP__ 不存在、[data-nav] 为 null → "Cannot read properties of null (reading 'click')"。
      现在按 URL 精确匹配 file://...report.html。
   2) 旧版固定 sleep(700) 等页面加载。现在轮询 __WISH_APP__，最多 20s。
   3) 每次跑用独立端口 + 临时 profile，避免上一轮残留的浏览器进程占着端口/配置。
*/
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(here, '..');
const reportPath = path.join(uiDir, 'report.html');
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

if (!fs.existsSync(reportPath)) {
  console.error('[e2e] 找不到 ui/report.html，先跑 node ui/_src/build.mjs');
  process.exit(2);
}
if (!fs.existsSync(EDGE)) {
  console.error(`[e2e] 找不到 Edge: ${EDGE}（这个自检依赖本机 Edge 的无头模式）`);
  process.exit(2);
}

const fileUrl = pathToFileURL(reportPath).href;
const PORT = 9400 + Math.floor(Math.random() * 300);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-e2e-'));

const proc = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-sync', '--no-service-autorun', '--disable-extensions',
  '--remote-debugging-port=' + PORT,
  '--user-data-dir=' + profile,
  '--window-size=1440,1200',
  fileUrl
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pageTarget() {
  let seen = [];
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const j = await r.json();
      const pages = j.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      seen = pages.map((t) => t.url);
      const ours = pages.find((t) => decodeURI(t.url) === decodeURI(fileUrl));
      if (ours) return ours;
    } catch { /* 还没起来 */ }
    await sleep(250);
  }
  throw new Error(`CDP 未就绪：没等到 ${fileUrl}\n看到的页面目标：\n  ${seen.join('\n  ') || '(无)'}\n` +
    '（若只看到 edge:// 内部页，说明浏览器没把 report.html 当启动页，检查 file URL 与 --user-data-dir）');
}

let allPass = true;
const ok = (cond, msg) => { console.log(`${cond ? '  PASS' : '  FAIL'}  ${msg}`); allPass = allPass && !!cond; };

const page = await pageTarget();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let seq = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
};
function send(method, params = {}) {
  const id = ++seq;
  return new Promise((res) => { pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
}
async function evalJs(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result && r.result.result ? r.result.result.value : undefined;
}
async function waitFor(expr, ms = 20000, label = expr) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (await evalJs(expr)) return true; } catch { /* 页面还没就绪 */ }
    await sleep(120);
  }
  return false;
}

await send('Runtime.enable');
await send('Page.enable');

console.log('\n=== 启动 ===');
ok(await waitFor('typeof window.__WISH_APP__ === "object"'), '页面加载完成、__WISH_APP__ 可用');
ok((await evalJs('decodeURI(location.href)')).endsWith('/ui/report.html'), 'CDP 连到的是 report.html');

console.log('\n=== 交互 ===');
const navCount = await evalJs('document.querySelectorAll("[data-nav]").length');
ok(navCount === 7, `左侧导航 7 项（含 v2 审查视图）: ${navCount}`);
ok((await evalJs('window.__WISH_APP__.nav().length')) === navCount, '导航项数与 app.nav() 一致（数据驱动）');
ok((await evalJs('document.querySelectorAll("[data-slot-card]").length')) === 0, '概览视图不含槽位卡（视图互斥）');
ok((await evalJs('document.querySelectorAll(".gate").length')) === 6, '概览门禁条 6 段');
ok((await evalJs('document.querySelectorAll("[src^=\\"http\\"],[href^=\\"http\\"]").length')) === 0, 'DOM 里 0 个外链资源');

/* 路由 */
await evalJs('document.querySelector(\'[data-nav="select"]\').click()');
await sleep(250);
ok((await evalJs('location.hash')) === '#/select', '点击导航 → hash 变化');
ok((await evalJs('document.querySelectorAll(".slot").length')) === 3, '选型视图渲染 3 个槽位卡');
ok((await evalJs('document.querySelectorAll(".plot").length')) === 3, '3 张内联 SVG 散点图');
ok((await evalJs('document.querySelectorAll(".plot g.pt title").length')) >= 9, '散点 <title> 悬停提示 ≥ 9');
ok((await evalJs('document.querySelectorAll(".stage.hard").length')) >= 3, '淘汰 stage 标签渲染');
ok((await evalJs('document.querySelector(".tier.on") ? document.querySelector(".tier.on").innerText.includes("当前") : false')) === true, '当前方案高亮');

/* 折叠：被淘汰默认收起，点击展开 */
const closed = await evalJs('document.querySelector("details.rej").open');
await evalJs('document.querySelector("details.rej summary").click()');
await sleep(150);
const opened = await evalJs('document.querySelector("details.rej").open');
ok(closed === false && opened === true, '「被淘汰」可折叠展开');

/* 概览 → 待处理项跳转 */
await evalJs('location.hash="#/overview"');
await sleep(250);
await evalJs('document.querySelector(".attn-item").click()');
await sleep(250);
const h = await evalJs('location.hash');
ok(h === '#/verify/erc', '点击待处理项 → 定位到 #/verify/erc');
ok((await evalJs('document.querySelector(\'details[data-layer="erc"]\').open')) === true, '跳转后该层自动展开');
ok((await evalJs('document.querySelectorAll(\'details.layer[open]\').length')) === 1, '仅失败层默认展开');

/* v2 审查视图 */
await evalJs('document.querySelector(\'[data-nav="review"]\').click()');
await sleep(300);
ok((await evalJs('location.hash')) === '#/review', '点击导航 → 审查视图');
ok((await evalJs('document.querySelectorAll("[data-zone]").length')) === 2, '可修 / 环境限制两个分区');
ok((await evalJs('document.querySelector(\'[data-zone="mustfix"]\').innerText')).includes('可修'), '可修分区标题');
ok((await evalJs('document.querySelector(\'[data-zone="blocked"]\').innerText')).includes('环境限制'), '环境限制分区标题');
ok((await evalJs('document.querySelectorAll("[data-mustfix]").length')) === 1, 'mustFix 条目 1 条');
ok((await evalJs('document.querySelectorAll("[data-blocked]").length')) === 1, 'blocked 条目 1 条');
ok((await evalJs('!!document.querySelector(\'[data-zone="blocked"] .blk-why\')')) === true, 'blocked 醒目展示 reason 块');
ok((await evalJs('document.querySelectorAll("[data-check]").length')) === 3, 'ERC / PCB DRC / DFM 三块');
ok((await evalJs('document.querySelectorAll("[data-skipped]").length')) === 4, '4 条未检查项显式列出');
ok((await evalJs('document.querySelectorAll("[data-checked]").length')) === 2, 'dfm.checked 两条都列出');
ok((await evalJs('document.querySelectorAll("[data-pcb-stat]").length')) === 4, 'PCB 读数 4 项');
ok((await evalJs('!!document.querySelector(\'[data-pcb-warn="no-outline"]\')')) === true, '无板框告警醒目');
ok((await evalJs('document.querySelector("[data-verdict]").classList.contains("v-fail")')) === true, 'verdict 用状态色（v-fail）');
await waitFor('(() => { const i = document.querySelector("[data-shot] img"); return !!i && i.complete && i.naturalWidth > 0; })()', 8000);
ok((await evalJs('document.querySelectorAll("[data-shot]").length')) === 2, '2 张内联截图');
ok((await evalJs('(() => { const i = document.querySelector("[data-shot] img"); return !!i && i.naturalWidth; })()')) > 0, 'data URI 真正解码成图（naturalWidth > 0）');

/* ---- 契约 v2.1 四条跟进项 ---- */
console.log('\n=== 契约 v2.1（ref 去重 / checked 双态 / 图片尺寸 / 来源徽标）===');
ok((await evalJs('document.querySelectorAll("[data-mustfix-ref]").length')) === 1, 'mustFix 条目带 ref');
ok((await evalJs('document.querySelectorAll("[data-issue-linked]").length')) === 1, '同 ref 的 issue 只留一条弱化副本');
ok((await evalJs('document.querySelectorAll(".diag.linked").length')) === 1, '弱化样式 .diag.linked 生效');
ok((await evalJs('document.querySelector(".diag.linked").innerText.includes("已列入可修")')) === true, '弱化条目显示「↑ 已列入可修」');
ok((await evalJs('!!document.querySelector(".diag.linked .diag-fix")')) === false, '弱化条目不再展开第二份 FIX 提示');
ok((await evalJs('document.querySelectorAll(".fix-hint").length')) === 1, '同一条 fixHint 全页只出现一次');
ok((await evalJs('document.querySelectorAll("[data-issue]:not([data-issue-linked])").length')) === 1, '未被收录的 issue 仍完整展示（不丢条目）');
ok((await evalJs('document.querySelectorAll(".ck.ok").length')) === 1, 'dfm.checked ok=true → 绿');
ok((await evalJs('document.querySelectorAll(".ck.ng").length')) === 1, 'dfm.checked ok=false → 红');
ok((await evalJs('document.querySelector(".ck.ng").getAttribute(`data-checked-ok`)')) === '0', '红态数据标记 ok=0');
ok((await evalJs('document.querySelector(".ck.ng").innerText.includes("minTraceWidth")')) === true, '红的是该检查项本身，不是笼统"已检查"');
ok((await evalJs('!!document.querySelector(".checked .ck-sum.ng")')) === true, 'checked 有「x/y 通过」汇总');
ok((await evalJs('document.querySelector("[data-shot] img").getAttribute(`width`)')) === '400', 'img width 属性 = 数据值 400');
ok((await evalJs('document.querySelector("[data-shot] img").getAttribute(`height`)')) === '250', 'img height 属性 = 数据值 250');
ok((await evalJs('(() => { const i = document.querySelector("[data-shot] img"); return Number(i.getAttribute(`width`)) === i.naturalWidth && Number(i.getAttribute(`height`)) === i.naturalHeight; })()')) === true, 'width/height 属性 = 图片真实像素（不是编的数字）');
ok((await evalJs('(() => { const i = document.querySelector("[data-shot] img"); const b = i.getBoundingClientRect(); return b.height > 0 && Math.abs(b.width / b.height - 400 / 250) < 0.02; })()')) === true, '渲染后宽高比仍是 400:250（height:auto 生效）');
ok((await evalJs('(() => { const i = document.querySelector("[data-shot] img"); return i.getBoundingClientRect().width <= i.parentElement.getBoundingClientRect().width + 0.5; })()')) === true, '图片不溢出容器（max-width:100%）');
ok((await evalJs('document.querySelectorAll("[data-source]").length')) === 1, '头部有 1 个来源徽标');
ok((await evalJs('document.querySelector("[data-source]").getAttribute(`data-source`)')) === 'mixed', '徽标显示 meta.source = mixed');
ok((await evalJs('document.querySelector(".srctag .sr-x").innerText.includes("不同源")')) === true, 'mixed 标出「两部分不同源」');

/* 复制 */
await evalJs('location.hash="#/artifacts"');
await sleep(250);
await evalJs('document.querySelector("[data-copy]").click()');
await sleep(200);
ok((await evalJs('document.querySelector("[data-copy]").textContent')) === '已复制', '复制命令按钮反馈');
ok((await evalJs('document.querySelector("[data-copy]").classList.contains("done")')) === true, '复制状态样式（状态变化提示）');
await sleep(1600);
ok((await evalJs('document.querySelector("[data-copy]").textContent')) === '复制命令', '1.6s 后复位');

/* 快捷键 */
await evalJs('document.dispatchEvent(new KeyboardEvent("keydown",{key:"6",bubbles:true}))');
await sleep(250);
ok((await evalJs('location.hash')) === '#/diff', '快捷键 6 → 改版视图');
ok((await evalJs('document.querySelectorAll("[data-lock]").length')) === 5, '5 条锁定约束');
ok((await evalJs('document.querySelectorAll("[data-source]").length')) === 1, '来源徽标跨视图常驻（不只审查视图有）');
ok((await evalJs('document.querySelector(".zero-n").textContent')) === '0', 'untouchedAtomCount 大字 = 0');
await evalJs('document.dispatchEvent(new KeyboardEvent("keydown",{key:"5",bubbles:true}))');
await sleep(250);
ok((await evalJs('location.hash')) === '#/review', '快捷键 5 → 审查视图');

/* 数据驱动：改一个字段重渲染应反映 */
const patched = await evalJs(`(() => {
  const d = window.__WISH__;
  const old = d.project.name;
  d.project.name = 'X-TEST-PROJECT';
  document.getElementById('root').innerHTML = window.__WISH_APP__.shell('overview');
  const seen = document.body.innerText.includes('X-TEST-PROJECT');
  d.project.name = old;
  return seen;
})()`);
ok(patched === true, '数据驱动：改 project.name 立即反映');

/* 数据驱动（v2）：改 verdict 后重绘，颜色跟着变 */
const v2patched = await evalJs(`(() => {
  const d = window.__WISH__;
  const old = d.review.verdict;
  d.review.verdict = 'pass';
  const html = window.__WISH_APP__.views.review();
  const seen = html.includes('v-pass');
  d.review.verdict = old;
  return seen;
})()`);
ok(v2patched === true, '数据驱动（v2）：改 review.verdict 颜色跟着变');

/* 去重只认 ref：给 dfm 的 issue 补一条同 ref 的 mustFix，重绘后应多一条弱化、提示不翻倍 */
const dedupProbe = await evalJs(`(() => {
  const d = window.__WISH__;
  const keep = d.review.mustFix.slice();
  d.review.mustFix = keep.concat([{
    area: 'dfm', code: 'minTraceWidth_below_process_limit', message: 'probe',
    fixHint: 'PROBE-HINT', ref: 'dfm#minTraceWidth_below_process_limit@0'
  }]);
  const html = window.__WISH_APP__.views.review();
  const out = {
    linked: (html.match(/data-issue-linked="1"/g) || []).length,
    hints: html.split('PROBE-HINT').length - 1
  };
  d.review.mustFix = keep;
  return out;
})()`);
ok(dedupProbe.linked === 2 && dedupProbe.hints === 1,
  `ref 驱动去重：跨块补 ref 后弱化 ${dedupProbe.linked} 条、提示仍 ${dedupProbe.hints} 次`);

console.log(`\n${allPass ? '交互全部通过' : '存在失败项'}\n`);

try { ws.close(); } catch { /* ignore */ }
try { proc.kill(); } catch { /* ignore */ }
await sleep(400);
try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Windows 上可能还占着，忽略 */ }
process.exit(allPass ? 0 : 1);