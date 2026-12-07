/* 交互自检：无头 Edge + CDP（路由 / 折叠 / 复制 / 快捷键 / 悬停 title） */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(here, '..');
const fileUrl = 'file:///' + path.join(uiDir, 'report.html').replace(/\\/g, '/').replace(/ /g, '%20');
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9333;

const proc = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=' + PORT,
  '--user-data-dir=' + path.join(uiDir, '_shots', '.e2e'),
  '--window-size=1440,1200',
  fileUrl
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function list() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const j = await r.json();
      const page = j.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch { /* 还没起来 */ }
    await sleep(250);
  }
  throw new Error('CDP 未就绪');
}

let allPass = true;
const ok = (cond, msg) => { console.log(`${cond ? '  PASS' : '  FAIL'}  ${msg}`); allPass = allPass && !!cond; };

const page = await list();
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

await send('Runtime.enable');
await send('Page.enable');
await sleep(700);

console.log('\n=== 交互 ===');
ok((await evalJs('typeof window.__WISH_APP__')) === 'object', '__WISH_APP__ 可用');
ok((await evalJs('document.querySelectorAll("[data-nav]").length')) === 6, '左侧导航 6 项');
ok((await evalJs('document.querySelectorAll("[data-slot-card]").length')) === 0, '概览视图不含槽位卡（视图互斥）');
ok((await evalJs('document.querySelectorAll(".gate").length')) === 6, '概览门禁条 6 段');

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

/* 复制 */
await evalJs('location.hash="#/artifacts"');
await sleep(250);
await evalJs('document.querySelector("[data-copy]").click()');
await sleep(120);
ok((await evalJs('document.querySelector("[data-copy]").textContent')) === '已复制', '复制命令按钮反馈');
ok((await evalJs('document.querySelector("[data-copy]").classList.contains("done")')) === true, '复制状态样式（状态变化提示）');
await sleep(1500);
ok((await evalJs('document.querySelector("[data-copy]").textContent')) === '复制命令', '1.4s 后复位');

/* 快捷键 */
await evalJs('document.dispatchEvent(new KeyboardEvent("keydown",{key:"5",bubbles:true}))');
await sleep(250);
ok((await evalJs('location.hash')) === '#/diff', '快捷键 5 → 改版视图');
ok((await evalJs('document.querySelectorAll("[data-lock]").length')) === 5, '5 条锁定约束');
ok((await evalJs('document.querySelector(".zero-n").textContent')) === '0', 'untouchedAtomCount 大字 = 0');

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

console.log(`\n${allPass ? '交互全部通过' : '存在失败项'}\n`);
ws.close();
proc.kill();
process.exit(allPass ? 0 : 1);
