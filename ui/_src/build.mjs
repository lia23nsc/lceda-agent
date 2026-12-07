/* 构建 ui/report.html：内联 CSS / JS / window.__WISH__ 数据（零外链）

   数据源：
     WISH_REPORT_DATA=<path>  → wish report 写出的 <工程>/build/report-data.json
     未设置                   → 回退仓库内 examples/report-data/demo.json
   读不到 / 解析失败 / 缺顶层字段 → 直接报错退出，绝不静默生成空报告。
*/
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(here, '..');
const repo = path.resolve(uiDir, '..');

const demoPath = path.join(repo, 'examples', 'report-data', 'demo.json');
const envData = process.env.WISH_REPORT_DATA;
const dataPath = envData ? path.resolve(process.env.WISH_REPORT_DATA) : demoPath;
const dataFrom = envData ? 'WISH_REPORT_DATA' : 'default(demo.json)';

function die(msg) {
  console.error(`[build] ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(dataPath)) {
  die(`找不到报告数据文件: ${dataPath}\n` +
    `        来源: ${dataFrom}${envData ? ' = ' + envData : ''}\n` +
    `        cwd : ${process.cwd()}\n` +
    '        提示: wish report 会写到 <工程>/build/report-data.json，把该路径传给 WISH_REPORT_DATA');
}
if (!fs.statSync(dataPath).isFile()) die(`报告数据路径不是文件: ${dataPath}`);

const css = fs.readFileSync(path.join(here, 'app.css'), 'utf8');
const js = fs.readFileSync(path.join(here, 'app.js'), 'utf8');
const tpl = fs.readFileSync(path.join(here, 'shell.html'), 'utf8');
const dataRaw = fs.readFileSync(dataPath, 'utf8');

let data;
try {
  data = JSON.parse(dataRaw); // 先验证是合法 JSON
} catch (e) {
  die(`报告数据不是合法 JSON: ${dataPath}\n        ${e.message}`);
}
if (!data || typeof data !== 'object' || Array.isArray(data)) die(`报告数据顶层不是对象: ${dataPath}`);
for (const k of ['meta', 'project']) {
  if (!data[k] || typeof data[k] !== 'object') die(`报告数据缺少顶层字段 "${k}": ${dataPath}`);
}

const inlineData = dataRaw.trim().replace(/<\/script/gi, '<\\/script');

for (const [name, body] of [['css', css], ['js', js], ['data', inlineData]]) {
  if (/<\/script/i.test(body)) throw new Error(`${name} 含有 </script，需转义`);
  if (/https?:\/\//.test(body)) throw new Error(`${name} 含有 http(s) 外链`);
}

const out = tpl
  .replace('/*__DATA__*/', () => inlineData)
  .replace('/*__CSS__*/', () => css)
  .replace('/*__JS__*/', () => js);

if (out.includes('/*__')) throw new Error('占位符未全部替换');

// 输出路径可用 WISH_REPORT_OUT 覆盖：wish report 会把真实报告写到工程目录，
// 避免覆盖仓库里的示例报告 ui/report.html（它是 demo 数据构建的）
const outPath = process.env.WISH_REPORT_OUT
  ? path.resolve(process.env.WISH_REPORT_OUT)
  : path.join(uiDir, 'report.html');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, out, 'utf8');
console.log(`built ${path.relative(repo, outPath) || outPath}  ${(Buffer.byteLength(out) / 1024).toFixed(1)} KB`);
console.log(`  data: ${path.relative(repo, dataPath)} (${dataFrom}, ${(Buffer.byteLength(dataRaw) / 1024).toFixed(1)} KB)`);
console.log(`  keys: ${Object.keys(data).join(', ')}`);
console.log(`  v2  : review=${data.review ? 'yes' : 'no'}  pcb=${data.pcb ? 'yes' : 'no'}  shots=${Array.isArray(data.shots) ? data.shots.length : 0}` +
  `  schema=${(data.meta && data.meta.schema) || '—'}  source=${(data.meta && data.meta.source) || '—'}`);